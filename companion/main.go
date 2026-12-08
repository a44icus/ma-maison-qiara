// qcompanion — compagnon local pour OpenQiara.
// Historique d'événements, enregistrements déclenchés (capture HLS), notifications ntfy.
// Stdlib uniquement. Cible: ARM v7 (caméra Qiara).
package main

import (
	"bufio"
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

const (
	oqBase   = "http://127.0.0.1:80"
	cfgPath  = "/data/companion.json"
	baseDir  = "/media/companion"
	recDir   = "/media/companion/rec"
	histFile = "/media/companion/history.jsonl"
	stateFile = "/media/companion/state.json"
	wwwDir   = "/media/companion/www" // web app (iPhone : Safari → écran d'accueil)
	apiPort  = ":8099"
)

type Config struct {
	AdminPass     string `json:"admin_pass"`
	NtfyServer    string `json:"ntfy_server"`
	NtfyTopic     string `json:"ntfy_topic"`
	NtfyEnabled   bool   `json:"ntfy_enabled"`
	RecordEnabled bool   `json:"record_enabled"`
	RecordSeconds int    `json:"record_seconds"`
	Retain        int    `json:"retain"`
	NotifyMotion  bool   `json:"notify_motion"`
	NotifyDoor    bool   `json:"notify_door"`
	NotifyAlarm   bool   `json:"notify_alarm"`
	Schedules     []Sched `json:"schedules"`
	// Santé des capteurs
	NotifyBattery bool `json:"notify_battery"` // alerte batterie faible (1×/24 h par capteur)
	BatteryLow    int  `json:"battery_low"`    // seuil en %
	NotifyOffline bool `json:"notify_offline"` // capteur injoignable / de retour
	// Contenu des alertes
	NotifySnapshot bool `json:"notify_snapshot"` // photo jointe
	NotifyActions  bool `json:"notify_actions"`  // boutons « Voir le direct » / « Désarmer »
	// Résumé quotidien
	DailySummary bool   `json:"daily_summary"`
	SummaryTime  string `json:"summary_time"` // "HH:MM"
	// Purge des clips selon l'espace disque
	DiskMaxPct int `json:"disk_max_pct"`
	// Vie privée : cache objectif fermé = pas de détection, d'enregistrement ni d'alerte
	PrivacyShutter bool `json:"privacy_shutter"`
}

// Sched : planification automatique (tourne sur la caméra, même app fermée).
// Action: arm_away|arm_night|disarm|shutter_open|shutter_close. Days: 0=dim..6=sam (vide=tous les jours).
type Sched struct {
	Action  string `json:"action"`
	Time    string `json:"time"` // "HH:MM"
	Days    []int  `json:"days"`
	Enabled bool   `json:"enabled"`
}

var (
	schedFired = map[string]string{}
	schedMu    sync.Mutex
)

var (
	cfg   Config
	cfgMu sync.RWMutex
	hist  []Event
	histMu sync.Mutex
	lastSensor = map[int]map[string]any{}
	debounce   = map[int]time.Time{}
	dbMu       sync.Mutex
	client     = &http.Client{Timeout: 15 * time.Second}
)

type Event struct {
	Time    int64  `json:"time"`
	Kind    string `json:"kind"`  // sensor|alarm
	Icon    string `json:"icon"`
	Title   string `json:"title"`
	Rec     string `json:"rec,omitempty"` // id d'enregistrement lié
}

func defaults() Config {
	return Config{NtfyServer: "https://ntfy.sh", RecordSeconds: 20, Retain: 50,
		NotifyMotion: true, NotifyDoor: true, NotifyAlarm: true,
		NotifyBattery: true, BatteryLow: 20, NotifyOffline: true,
		NotifySnapshot: true, NotifyActions: true,
		DailySummary: true, SummaryTime: "20:00", DiskMaxPct: 80}
}
func loadCfg() {
	cfg = defaults()
	b, err := os.ReadFile(cfgPath)
	if err == nil {
		_ = json.Unmarshal(b, &cfg)
	}
	sanitize(&cfg)
}

var hhmm = regexp.MustCompile(`^([01][0-9]|2[0-3]):[0-5][0-9]$`)

func sanitize(c *Config) {
	if c.NtfyServer == "" { c.NtfyServer = "https://ntfy.sh" }
	if c.RecordSeconds <= 0 { c.RecordSeconds = 20 }
	if c.RecordSeconds > 120 { c.RecordSeconds = 120 }
	if c.Retain <= 0 { c.Retain = 50 }
	if c.BatteryLow <= 0 || c.BatteryLow > 100 { c.BatteryLow = 20 }
	if !hhmm.MatchString(c.SummaryTime) { c.SummaryTime = "20:00" }
	if c.DiskMaxPct < 10 || c.DiskMaxPct > 95 { c.DiskMaxPct = 80 }
}
func saveCfg() {
	b, _ := json.MarshalIndent(cfg, "", "  ")
	tmp := cfgPath + ".tmp"
	_ = os.WriteFile(tmp, b, 0600)
	_ = os.Rename(tmp, cfgPath)
}

func oqAuth() string {
	cfgMu.RLock(); p := cfg.AdminPass; cfgMu.RUnlock()
	return "Basic " + base64.StdEncoding.EncodeToString([]byte("admin:"+p))
}
func oqGet(path string) (*http.Response, error) {
	req, _ := http.NewRequest("GET", oqBase+path, nil)
	req.Header.Set("Authorization", oqAuth())
	return client.Do(req)
}
func oqPost(path, body string) {
	req, _ := http.NewRequest("POST", oqBase+path, strings.NewReader(body))
	req.Header.Set("Authorization", oqAuth())
	req.Header.Set("Content-Type", "application/json")
	if r, e := client.Do(req); e == nil { r.Body.Close() }
}

// ---- history ----
func addEvent(e Event) {
	histMu.Lock()
	hist = append(hist, e)
	if len(hist) > 500 { hist = hist[len(hist)-500:] }
	histMu.Unlock()
	if f, err := os.OpenFile(histFile, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0644); err == nil {
		b, _ := json.Marshal(e); f.Write(append(b, '\n')); f.Close()
	}
}
func loadHist() {
	f, err := os.Open(histFile); if err != nil { return }
	defer f.Close()
	sc := bufio.NewScanner(f); sc.Buffer(make([]byte, 1<<20), 1<<20)
	for sc.Scan() {
		var e Event; if json.Unmarshal(sc.Bytes(), &e) == nil { hist = append(hist, e) }
	}
	if len(hist) > 500 { hist = hist[len(hist)-500:] }
}

// ---- ntfy ----
type notif struct {
	Title, Msg, Tags, Prio string
	Actions                string // format simple ntfy : "view, Libellé, url; http, ..."
	Image                  []byte // JPEG joint (optionnel)
}

var upClient = &http.Client{Timeout: 45 * time.Second}

// send publie sur ntfy. Tous les champs passent en paramètres d'URL (UTF-8
// sûr, contrairement aux en-têtes HTTP) ; le corps ne porte que la photo.
func send(n notif) {
	cfgMu.RLock(); c := cfg; cfgMu.RUnlock()
	if !c.NtfyEnabled || c.NtfyTopic == "" { return }
	q := url.Values{}
	q.Set("title", n.Title)
	q.Set("message", n.Msg)
	if n.Tags != "" { q.Set("tags", n.Tags) }
	if n.Prio == "" { n.Prio = "high" }
	q.Set("priority", n.Prio)
	if n.Actions != "" { q.Set("actions", n.Actions) }
	method := "POST"
	var body io.Reader = http.NoBody
	if len(n.Image) > 0 {
		method = "PUT"
		body = bytes.NewReader(n.Image)
		q.Set("filename", "photo.jpg")
	}
	u := strings.TrimRight(c.NtfyServer, "/") + "/" + url.PathEscape(c.NtfyTopic) + "?" + q.Encode()
	req, err := http.NewRequest(method, u, body)
	if err != nil { return }
	r, e := upClient.Do(req)
	if e != nil {
		fmt.Println("ntfy:", e)
		if len(n.Image) > 0 { n.Image = nil; send(n) } // repli sans photo
		return
	}
	io.Copy(io.Discard, r.Body); r.Body.Close()
	if r.StatusCode >= 300 {
		fmt.Println("ntfy: HTTP", r.StatusCode)
		if len(n.Image) > 0 { n.Image = nil; send(n) }
	}
}

func ntfy(title, msg, tags string) { send(notif{Title: title, Msg: msg, Tags: tags}) }

// alert : notification d'événement (porte, mouvement, alarme), envoyée tout
// de suite, avec photo et boutons si activés.
func alert(title, msg, tags string) {
	cfgMu.RLock(); c := cfg; cfgMu.RUnlock()
	if !c.NtfyEnabled || c.NtfyTopic == "" { return }
	go func() {
		n := notif{Title: title, Msg: msg, Tags: tags, Prio: "high"}
		if c.NotifyActions { n.Actions = alertActions() }
		if c.NotifySnapshot { n.Image = snapshot() }
		send(n)
	}()
}

// ---- boutons de notification (jeton à usage unique) ----
var (
	tokens   = map[string]time.Time{}
	tokensMu sync.Mutex
)

func newToken() string {
	b := make([]byte, 16); rand.Read(b)
	t := hex.EncodeToString(b)
	tokensMu.Lock()
	for k, exp := range tokens { if time.Now().After(exp) { delete(tokens, k) } }
	tokens[t] = time.Now().Add(2 * time.Hour)
	tokensMu.Unlock()
	return t
}
func useToken(t string) bool {
	tokensMu.Lock(); defer tokensMu.Unlock()
	exp, ok := tokens[t]
	delete(tokens, t)
	return ok && time.Now().Before(exp)
}
func lanIP() string {
	try := func(ifi *net.Interface) string {
		addrs, _ := ifi.Addrs()
		for _, a := range addrs {
			if ipn, ok := a.(*net.IPNet); ok && ipn.IP.To4() != nil && !ipn.IP.IsLoopback() { return ipn.IP.String() }
		}
		return ""
	}
	if ifi, err := net.InterfaceByName("ssv0"); err == nil { if ip := try(ifi); ip != "" { return ip } }
	ifs, _ := net.Interfaces()
	for i := range ifs { if ip := try(&ifs[i]); ip != "" { return ip } }
	return ""
}
func alertActions() string {
	ip := lanIP()
	if ip == "" { return "" }
	return "view, Voir le direct, http://" + ip + "/; " +
		"http, Désarmer, http://" + ip + apiPort + "/api/quick?a=disarm&t=" + newToken() + ", method=POST, clear=true"
}

// ---- photo : JPEG 1280×720 que hlcamd diffuse en multicast local (1/s) ----
func snapshot() []byte {
	oqPost("/api/v1/commands/stream/start", "{}")
	ifi, err := net.InterfaceByName("lo")
	if err != nil { return nil }
	conn, err := net.ListenMulticastUDP("udp4", ifi, &net.UDPAddr{IP: net.ParseIP("224.0.0.1"), Port: 9610})
	if err != nil { fmt.Println("snapshot:", err); return nil }
	defer conn.Close()
	_ = conn.SetReadBuffer(1 << 20)
	_ = conn.SetDeadline(time.Now().Add(8 * time.Second))
	buf := make([]byte, 64<<10)
	var frame []byte
	var seq, have uint32
	started := false
	for {
		n, _, err := conn.ReadFrom(buf)
		if err != nil { fmt.Println("snapshot: pas d'image", err); return nil }
		p := buf[:n]
		if len(p) < 24 { continue }
		// en-tête 24 o (LE) : ts u64, flags u8, n/m u8, seqno u32, offset u32, total u32, size u16
		sq := binary.LittleEndian.Uint32(p[10:])
		off := binary.LittleEndian.Uint32(p[14:])
		total := binary.LittleEndian.Uint32(p[18:])
		size := uint32(binary.LittleEndian.Uint16(p[22:]))
		if 24+int(size) > len(p) || uint64(off)+uint64(size) > uint64(total) || total > 4<<20 { continue }
		if !started || sq != seq || uint32(len(frame)) != total {
			started, seq, have = true, sq, 0
			frame = make([]byte, total)
		}
		copy(frame[off:], p[24:24+size])
		have += size
		if have >= total {
			started = false
			if len(frame) > 2 && frame[0] == 0xff && frame[1] == 0xd8 { return frame }
		}
	}
}

// ---- SSE ----
func sseLoop() {
	for {
		cfgMu.RLock(); hasPass := cfg.AdminPass != ""; cfgMu.RUnlock()
		if !hasPass { time.Sleep(5 * time.Second); continue }
		req, _ := http.NewRequest("GET", oqBase+"/api/v1/events", nil)
		req.Header.Set("Authorization", oqAuth())
		cl := &http.Client{Timeout: 0}
		resp, err := cl.Do(req)
		if err != nil { time.Sleep(4 * time.Second); continue }
		rd := bufio.NewReader(resp.Body)
		var ev, data string
		for {
			line, err := rd.ReadString('\n')
			if err != nil { break }
			line = strings.TrimRight(line, "\r\n")
			if line == "" {
				if data != "" { handleSSE(ev, data) }
				ev, data = "", ""
				continue
			}
			if strings.HasPrefix(line, "event:") { ev = strings.TrimSpace(line[6:]) }
			if strings.HasPrefix(line, "data:") { data += strings.TrimSpace(line[5:]) }
		}
		resp.Body.Close()
		time.Sleep(2 * time.Second)
	}
}

func asStr(m map[string]any, k string) string { if v, ok := m[k].(string); ok { return v }; return "" }
func asBool(m map[string]any, k string) bool { b, _ := m[k].(bool); return b }
func asInt(m map[string]any, k string) int { if f, ok := m[k].(float64); ok { return int(f) }; return 0 }

func handleSSE(ev, data string) {
	var d map[string]any
	if json.Unmarshal([]byte(data), &d) != nil { return }
	switch ev {
	case "sensor":
		onSensor(d)
	case "alarm":
		onAlarm(d)
	}
}

func dbOK(id int) bool {
	dbMu.Lock(); defer dbMu.Unlock()
	if t, ok := debounce[id]; ok && time.Since(t) < 30*time.Second { return false }
	debounce[id] = time.Now(); return true
}

func sensorType(d map[string]any) string {
	tn := strings.ToUpper(asStr(d, "type"))
	if tn == "" { tn = strings.ToUpper(asStr(d, "type_name")) }
	return tn
}
// labels : noms donnés aux capteurs (relevés via /api/v1/sensors), car les
// événements SSE d'OpenQiara n'incluent pas le libellé.
var (
	labels   = map[int]string{}
	labelsMu sync.Mutex
)

func sensorName(d map[string]any) string {
	id := asInt(d, "id")
	labelsMu.Lock(); defer labelsMu.Unlock()
	if l := asStr(d, "label"); l != "" { labels[id] = l; return l }
	if l := labels[id]; l != "" { return l }
	return typeName(sensorType(d)) + " #" + itoa(id)
}

func onSensor(d map[string]any) {
	id := asInt(d, "id")
	tn := sensorType(d)
	checkHealth(d)
	prev := lastSensor[id]
	lastSensor[id] = d
	name := sensorName(d)
	cfgMu.RLock(); c := cfg; cfgMu.RUnlock()
	if c.PrivacyShutter && shutterClosed() { return } // vie privée : rien n'est détecté, enregistré ni notifié
	if strings.Contains(tn, "DWS") {
		open := asBool(d, "open")
		if open && (prev == nil || !asBool(prev, "open")) {
			e := Event{Time: now(), Kind: "sensor", Icon: "door-open", Title: name + " ouvert"}
			if c.NotifyDoor { alert("Ouverture détectée", name+" vient de s'ouvrir", "door,warning") }
			if c.RecordEnabled && dbOK(id) { e.Rec = startRecord("Ouverture — " + name) }
			addEvent(e)
		} else if prev != nil && asBool(prev, "open") && !open {
			addEvent(Event{Time: now(), Kind: "sensor", Icon: "door-closed", Title: name + " fermé"})
		}
	} else if strings.Contains(tn, "PIR") {
		motion := asBool(d, "motion")
		if motion && (prev == nil || !asBool(prev, "motion")) {
			e := Event{Time: now(), Kind: "sensor", Icon: "scan-eye", Title: "Mouvement — " + name}
			if c.NotifyMotion { alert("Mouvement détecté", name, "eye,warning") }
			if c.RecordEnabled && dbOK(id) { e.Rec = startRecord("Mouvement — " + name) }
			addEvent(e)
		}
	}
}

// ---- vie privée : état du cache objectif ----
// OpenQiara n'expose pas l'état du cache par son API, mais l'enregistre
// dans sa config (shutter_closed, absent quand il est ouvert).
const oqCfgPath = "/data/openqiara.json"

var shutterState atomic.Bool

func readShutter() (closed bool, ok bool) {
	b, err := os.ReadFile(oqCfgPath)
	if err != nil { return false, false }
	var v struct{ ShutterClosed bool `json:"shutter_closed"` }
	if json.Unmarshal(b, &v) != nil { return false, false }
	return v.ShutterClosed, true
}
func shutterClosed() bool {
	if c, ok := readShutter(); ok { shutterState.Store(c) }
	return shutterState.Load()
}

// shutterLoop note dans l'historique chaque changement d'état du cache.
func shutterLoop() {
	last, _ := readShutter()
	shutterState.Store(last)
	var lastMod time.Time
	for {
		time.Sleep(3 * time.Second)
		st, err := os.Stat(oqCfgPath)
		if err != nil || st.ModTime().Equal(lastMod) { continue }
		lastMod = st.ModTime()
		c, ok := readShutter()
		if !ok || c == last { continue }
		last = c
		shutterState.Store(c)
		cfgMu.RLock(); priv := cfg.PrivacyShutter; cfgMu.RUnlock()
		title := "Cache objectif ouvert"
		icon := "eye"
		if c {
			title, icon = "Cache objectif fermé", "eye-off"
		}
		if priv {
			if c { title += " — détections et alertes suspendues" } else { title += " — détections et alertes reprises" }
		}
		addEvent(Event{Time: now(), Kind: "privacy", Icon: icon, Title: title})
	}
}

// ---- santé des capteurs : batterie faible, capteur injoignable ----
var (
	healthMu    sync.Mutex
	reach       = map[int]bool{}
	batNotified = map[string]int64{} // id -> dernier envoi (persisté)
	sensorCache []map[string]any
)

func loadState() {
	b, err := os.ReadFile(stateFile); if err != nil { return }
	var s struct{ Bat map[string]int64 `json:"bat"` }
	if json.Unmarshal(b, &s) == nil && s.Bat != nil { batNotified = s.Bat }
}
func saveState() { // healthMu tenu
	b, _ := json.Marshal(map[string]any{"bat": batNotified})
	_ = os.WriteFile(stateFile+".tmp", b, 0644)
	_ = os.Rename(stateFile+".tmp", stateFile)
}

func checkHealth(d map[string]any) {
	id := asInt(d, "id")
	if id == 0 { return }
	name := sensorName(d)
	cfgMu.RLock(); c := cfg; cfgMu.RUnlock()
	var out []func()
	healthMu.Lock()
	if r, ok := d["reachable"].(bool); ok {
		prev, known := reach[id]
		reach[id] = r
		if !r && (!known || prev) {
			out = append(out, func() {
				addEvent(Event{Time: now(), Kind: "health", Icon: "wifi-off", Title: name + " injoignable"})
				if c.NotifyOffline { send(notif{Title: "Capteur injoignable", Msg: name + " ne répond plus (pile, portée ?)", Tags: "warning,electric_plug", Prio: "high"}) }
			})
		} else if r && known && !prev {
			out = append(out, func() {
				addEvent(Event{Time: now(), Kind: "health", Icon: "wifi", Title: name + " de nouveau joignable"})
				if c.NotifyOffline { send(notif{Title: "Capteur de retour", Msg: name + " répond à nouveau", Tags: "white_check_mark", Prio: "default"}) }
			})
		}
	}
	if b, ok := d["battery"].(float64); ok && b > 0 && int(b) <= c.BatteryLow {
		k := itoa(id)
		if now()-batNotified[k] > 24*3600 {
			batNotified[k] = now()
			saveState()
			pct := int(b)
			out = append(out, func() {
				addEvent(Event{Time: now(), Kind: "health", Icon: "battery-low", Title: fmt.Sprintf("%s : batterie %d %%", name, pct)})
				if c.NotifyBattery { send(notif{Title: "Batterie faible", Msg: fmt.Sprintf("%s : %d %% — à recharger ou remplacer", name, pct), Tags: "battery", Prio: "default"}) }
			})
		}
	} else if ok && int(b) > c.BatteryLow+10 {
		delete(batNotified, itoa(id)) // rechargée : réarme l'alerte
	}
	healthMu.Unlock()
	for _, f := range out { f() }
}

func fetchSensors() []map[string]any {
	resp, err := oqGet("/api/v1/sensors")
	if err != nil { return nil }
	defer resp.Body.Close()
	if resp.StatusCode != 200 { return nil }
	var list []map[string]any
	if json.NewDecoder(resp.Body).Decode(&list) != nil { return nil }
	return list
}

// healthLoop : relève l'état des capteurs toutes les 10 min (le flux SSE ne
// renvoie un capteur que quand il change) et purge les clips chaque heure.
func healthLoop() {
	time.Sleep(30 * time.Second)
	for i := 0; ; i++ {
		cfgMu.RLock(); hasPass := cfg.AdminPass != ""; cfgMu.RUnlock()
		if hasPass {
			if list := fetchSensors(); list != nil {
				healthMu.Lock(); sensorCache = list; healthMu.Unlock()
				for _, d := range list { checkHealth(d) }
			}
		}
		if i%6 == 0 { retention() }
		time.Sleep(10 * time.Minute)
	}
}

func onAlarm(d map[string]any) {
	st := asStr(d, "state")
	if st == "" { return }
	icon, title := "shield-check", "Alarme : "+alarmLabel(st)
	switch st {
	case "armed_away", "armed_night": icon = "lock"
	case "arming", "pending": icon = "hourglass"
	case "triggered": icon = "siren"
	}
	e := Event{Time: now(), Kind: "alarm", Icon: icon, Title: title}
	cfgMu.RLock(); c := cfg; cfgMu.RUnlock()
	if st == "triggered" {
		if c.NotifyAlarm { alert("🚨 ALARME", "Intrusion détectée à la maison", "rotating_light") }
		if c.RecordEnabled { e.Rec = startRecord("ALARME déclenchée") }
	}
	addEvent(e)
}

// ---- recording (capture HLS VOD) ----
var recIDMu sync.Mutex

// startRecord réserve un id de clip et lance la capture en arrière-plan, pour
// ne pas bloquer le flux d'événements pendant la durée du clip.
func startRecord(trigger string) string {
	recIDMu.Lock()
	base := time.Now().Format("20060102-150405")
	id := base
	for i := 2; ; i++ {
		if _, err := os.Stat(filepath.Join(recDir, id)); os.IsNotExist(err) { break }
		id = fmt.Sprintf("%s-%d", base, i)
	}
	err := os.MkdirAll(filepath.Join(recDir, id), 0755)
	recIDMu.Unlock()
	if err != nil { return "" }
	go record(id, trigger)
	return id
}

func record(id, trigger string) {
	dir := filepath.Join(recDir, id)
	oqPost("/api/v1/commands/stream/start", "{}")
	time.Sleep(2 * time.Second)

	cfgMu.RLock(); secs := cfg.RecordSeconds; cfgMu.RUnlock()
	deadline := time.Now().Add(time.Duration(secs) * time.Second)
	seen := map[string]bool{}
	type seg struct{ name string; dur string }
	var segs []seg
	maxDur := 0.0
	for time.Now().Before(deadline) {
		names, durs := mediaSegments()
		for i, n := range names {
			if seen[n] { continue }
			local := fmt.Sprintf("seg%03d.ts", len(segs))
			if downloadSeg(n, filepath.Join(dir, local)) {
				seen[n] = true
				segs = append(segs, seg{local, durs[i]})
				if f := parseF(durs[i]); f > maxDur { maxDur = f }
			}
		}
		time.Sleep(2 * time.Second)
	}
	if len(segs) == 0 { os.RemoveAll(dir); return }
	// write VOD playlist
	var b strings.Builder
	b.WriteString("#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-PLAYLIST-TYPE:VOD\n")
	b.WriteString(fmt.Sprintf("#EXT-X-TARGETDURATION:%d\n#EXT-X-MEDIA-SEQUENCE:0\n", int(maxDur)+1))
	for _, s := range segs {
		d := s.dur; if d == "" { d = "2.0" }
		b.WriteString("#EXTINF:" + d + ",\n" + s.name + "\n")
	}
	b.WriteString("#EXT-X-ENDLIST\n")
	os.WriteFile(filepath.Join(dir, "index.m3u8"), []byte(b.String()), 0644)
	meta := map[string]any{"id": id, "time": now(), "trigger": trigger, "segments": len(segs)}
	mb, _ := json.Marshal(meta)
	os.WriteFile(filepath.Join(dir, "meta.json"), mb, 0644)
	go retention()
}

func mediaSegments() ([]string, []string) {
	// master -> media playlist -> segments
	media := "/stream/main_stream.m3u8"
	resp, err := oqGet(media)
	if err != nil || resp.StatusCode != 200 {
		if resp != nil { resp.Body.Close() }
		// fallback: parse master for media name
		m, e := oqGet("/stream/HLS_TEST.m3u8")
		if e != nil { return nil, nil }
		body, _ := io.ReadAll(m.Body); m.Body.Close()
		for _, l := range strings.Split(string(body), "\n") {
			l = strings.TrimSpace(l)
			if l != "" && !strings.HasPrefix(l, "#") && strings.HasSuffix(l, ".m3u8") {
				media = "/stream/" + l; break
			}
		}
		resp, err = oqGet(media)
		if err != nil || resp.StatusCode != 200 { if resp != nil { resp.Body.Close() }; return nil, nil }
	}
	body, _ := io.ReadAll(resp.Body); resp.Body.Close()
	var names, durs []string
	lastDur := ""
	for _, l := range strings.Split(string(body), "\n") {
		l = strings.TrimSpace(l)
		if strings.HasPrefix(l, "#EXTINF:") {
			lastDur = strings.TrimSuffix(strings.TrimPrefix(l, "#EXTINF:"), ",")
			lastDur = strings.TrimRight(lastDur, ",")
		} else if l != "" && !strings.HasPrefix(l, "#") && strings.HasSuffix(l, ".ts") {
			names = append(names, l); durs = append(durs, lastDur); lastDur = ""
		}
	}
	return names, durs
}
func downloadSeg(name, dst string) bool {
	resp, err := oqGet("/stream/" + name)
	if err != nil || resp.StatusCode != 200 { if resp != nil { resp.Body.Close() }; return false }
	defer resp.Body.Close()
	f, err := os.Create(dst); if err != nil { return false }
	n, err := io.Copy(f, resp.Body)
	f.Close()
	// Un segment du flux live peut être servi vide s'il est encore en cours
	// d'écriture : on le rejette (0 octet casse la lecture hls.js) pour le
	// réessayer au tour suivant, une fois complet.
	if err != nil || n == 0 { os.Remove(dst); return false }
	return true
}
func isFav(id string) bool { _, e := os.Stat(filepath.Join(recDir, id, ".fav")); return e == nil }
var retMu sync.Mutex

// diskPct : pourcentage utilisé de la partition des enregistrements.
func diskPct() int {
	var s syscall.Statfs_t
	if syscall.Statfs(baseDir, &s) != nil { return 0 }
	// même calcul que df : utilisé / (utilisé + disponible)
	used := uint64(s.Blocks) - uint64(s.Bfree)
	avail := uint64(s.Bavail)
	if used+avail == 0 { return 0 }
	return int((used*100 + used + avail - 1) / (used + avail))
}

func retention() {
	retMu.Lock(); defer retMu.Unlock()
	cfgMu.RLock(); keep := cfg.Retain; maxPct := cfg.DiskMaxPct; cfgMu.RUnlock()
	ents, _ := os.ReadDir(recDir)
	var dirs []os.DirEntry
	for _, e := range ents {
		// les favoris ne sont jamais supprimés auto ; un clip sans meta.json est en cours
		if !e.IsDir() || isFav(e.Name()) { continue }
		if _, err := os.Stat(filepath.Join(recDir, e.Name(), "meta.json")); err != nil { continue }
		dirs = append(dirs, e)
	}
	sort.Slice(dirs, func(i, j int) bool { return dirs[i].Name() < dirs[j].Name() })
	for len(dirs) > keep {
		os.RemoveAll(filepath.Join(recDir, dirs[0].Name()))
		dirs = dirs[1:]
	}
	// Puis selon l'espace : on supprime les plus anciens tant que le seuil est dépassé.
	purged := 0
	for len(dirs) > 0 && maxPct > 0 && diskPct() > maxPct {
		os.RemoveAll(filepath.Join(recDir, dirs[0].Name()))
		dirs = dirs[1:]
		purged++
	}
	if purged > 0 {
		addEvent(Event{Time: now(), Kind: "health", Icon: "download", Title: fmt.Sprintf("Carte SD pleine à plus de %d %% : %d ancien(s) clip(s) supprimé(s)", maxPct, purged)})
	}
}

// ---- HTTP API for the app ----
func cors(w http.ResponseWriter) {
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Access-Control-Allow-Methods", "GET,PUT,POST,DELETE,OPTIONS")
	w.Header().Set("Access-Control-Allow-Headers", "Authorization,Content-Type")
}
func authOK(r *http.Request) bool {
	cfgMu.RLock(); p := cfg.AdminPass; cfgMu.RUnlock()
	if p == "" { return true } // non configuré: autorise le bootstrap
	u, pw, ok := r.BasicAuth()
	return ok && u == "admin" && pw == p
}
func verifyAgainstOQ(pass string) bool {
	req, _ := http.NewRequest("GET", oqBase+"/api/v1/status", nil)
	req.Header.Set("Authorization", "Basic "+base64.StdEncoding.EncodeToString([]byte("admin:"+pass)))
	r, e := client.Do(req)
	if e != nil { return false }
	r.Body.Close()
	return r.StatusCode == 200
}

func serveAPI() {
	mux := http.NewServeMux()
	mux.HandleFunc("/api/health", func(w http.ResponseWriter, r *http.Request) {
		cors(w); w.Write([]byte(`{"ok":true,"service":"qcompanion"}`))
	})
	mux.HandleFunc("/api/config", func(w http.ResponseWriter, r *http.Request) {
		cors(w)
		if r.Method == "OPTIONS" { return }
		if r.Method == "PUT" {
			body, _ := io.ReadAll(r.Body)
			// Fusion : les champs absents du corps (ex. ancienne version de
			// l'appli) gardent leur valeur actuelle au lieu d'être remis à zéro.
			cfgMu.RLock(); in := cfg; in.Schedules = append([]Sched(nil), cfg.Schedules...); cfgMu.RUnlock()
			in.AdminPass = ""
			if json.Unmarshal(body, &in) != nil { http.Error(w, `{"error":"json"}`, 400); return }
			// bootstrap/màj du mot de passe: vérifier contre OpenQiara
			if in.AdminPass != "" {
				if !verifyAgainstOQ(in.AdminPass) { http.Error(w, `{"error":"mot de passe invalide"}`, 401); return }
			} else if !authOK(r) { http.Error(w, `{"error":"auth"}`, 401); return }
			sanitize(&in)
			cfgMu.Lock()
			if in.AdminPass == "" { in.AdminPass = cfg.AdminPass }
			cfg = in
			saveCfg()
			cfgMu.Unlock()
			w.Write([]byte(`{"ok":true}`)); return
		}
		if !authOK(r) { http.Error(w, `{"error":"auth"}`, 401); return }
		cfgMu.RLock(); c := cfg; cfgMu.RUnlock()
		c.AdminPass = "" // ne jamais renvoyer
		json.NewEncoder(w).Encode(c)
	})
	mux.HandleFunc("/api/history", func(w http.ResponseWriter, r *http.Request) {
		cors(w); if r.Method == "OPTIONS" { return }
		if !authOK(r) { http.Error(w, `{"error":"auth"}`, 401); return }
		histMu.Lock(); out := make([]Event, len(hist)); copy(out, hist); histMu.Unlock()
		// renvoyer du plus récent au plus ancien
		for i, j := 0, len(out)-1; i < j; i, j = i+1, j-1 { out[i], out[j] = out[j], out[i] }
		json.NewEncoder(w).Encode(out)
	})
	mux.HandleFunc("/api/ntfy/test", func(w http.ResponseWriter, r *http.Request) {
		cors(w); if r.Method == "OPTIONS" { return }
		if !authOK(r) { http.Error(w, `{"error":"auth"}`, 401); return }
		// Même chemin qu'une vraie alerte : photo et boutons si activés.
		alert("Test Ma Maison", "Les notifications fonctionnent 🎉", "white_check_mark")
		w.Write([]byte(`{"ok":true}`))
	})
	mux.HandleFunc("/api/recordings", func(w http.ResponseWriter, r *http.Request) {
		cors(w); if r.Method == "OPTIONS" { return }
		if !authOK(r) { http.Error(w, `{"error":"auth"}`, 401); return }
		ents, _ := os.ReadDir(recDir)
		var list []map[string]any
		for _, e := range ents {
			if !e.IsDir() { continue }
			mb, err := os.ReadFile(filepath.Join(recDir, e.Name(), "meta.json"))
			if err != nil { continue }
			var m map[string]any; json.Unmarshal(mb, &m); m["fav"] = isFav(e.Name()); list = append(list, m)
		}
		sort.Slice(list, func(i, j int) bool { return fmt.Sprint(list[i]["id"]) > fmt.Sprint(list[j]["id"]) })
		json.NewEncoder(w).Encode(list)
	})
	// Favori (protège de la suppression auto).
	mux.HandleFunc("/api/recordings/fav", func(w http.ResponseWriter, r *http.Request) {
		cors(w); if r.Method == "OPTIONS" { return }
		if !authOK(r) { http.Error(w, `{"error":"auth"}`, 401); return }
		id := r.URL.Query().Get("id")
		if id == "" || strings.ContainsAny(id, "/\\.") { http.Error(w, `{"error":"id"}`, 400); return }
		fp := filepath.Join(recDir, id, ".fav")
		if r.URL.Query().Get("fav") == "1" { os.WriteFile(fp, []byte("1"), 0644) } else { os.Remove(fp) }
		w.Write([]byte(`{"ok":true}`))
	})
	// /api/rec/<id>/<file>  (lecture des segments et m3u8)
	mux.HandleFunc("/api/rec/", func(w http.ResponseWriter, r *http.Request) {
		cors(w); if r.Method == "OPTIONS" { return }
		if !authOK(r) { http.Error(w, "auth", 401); return }
		rel := strings.TrimPrefix(r.URL.Path, "/api/rec/")
		rel = filepath.Clean("/" + rel)
		p := filepath.Join(recDir, rel)
		if !strings.HasPrefix(p, recDir) { http.Error(w, "no", 403); return }
		// Téléchargement : concatène les segments .ts en un seul MPEG-TS lisible/partageable.
		if strings.HasSuffix(p, "/download") {
			dir := strings.TrimSuffix(p, "/download")
			if !strings.HasPrefix(dir, recDir) { http.Error(w, "no", 403); return }
			ents, _ := os.ReadDir(dir)
			var segs []string
			for _, e := range ents { if strings.HasPrefix(e.Name(), "seg") && strings.HasSuffix(e.Name(), ".ts") { segs = append(segs, e.Name()) } }
			sort.Strings(segs)
			if len(segs) == 0 { http.Error(w, "empty", 404); return }
			w.Header().Set("Content-Type", "video/mp2t")
			w.Header().Set("Content-Disposition", `attachment; filename="`+filepath.Base(dir)+`.ts"`)
			for _, s := range segs { if f, err := os.Open(filepath.Join(dir, s)); err == nil { io.Copy(w, f); f.Close() } }
			return
		}
		if strings.HasSuffix(p, ".m3u8") { w.Header().Set("Content-Type", "application/vnd.apple.mpegurl") }
		if strings.HasSuffix(p, ".ts") { w.Header().Set("Content-Type", "video/mp2t") }
		http.ServeFile(w, r, p)
	})
	mux.HandleFunc("/api/recordings/delete", func(w http.ResponseWriter, r *http.Request) {
		cors(w); if r.Method == "OPTIONS" { return }
		if !authOK(r) { http.Error(w, `{"error":"auth"}`, 401); return }
		id := r.URL.Query().Get("id")
		if id == "" || strings.ContainsAny(id, "/\\.") { http.Error(w, `{"error":"id"}`, 400); return }
		os.RemoveAll(filepath.Join(recDir, id))
		w.Write([]byte(`{"ok":true}`))
	})
	// Enregistrement manuel à la demande.
	mux.HandleFunc("/api/record", func(w http.ResponseWriter, r *http.Request) {
		cors(w); if r.Method == "OPTIONS" { return }
		if !authOK(r) { http.Error(w, `{"error":"auth"}`, 401); return }
		id := startRecord("Enregistrement manuel")
		json.NewEncoder(w).Encode(map[string]any{"ok": id != "", "id": id})
	})
	// Bouton « Désarmer » d'une notification : jeton à usage unique (2 h).
	mux.HandleFunc("/api/quick", func(w http.ResponseWriter, r *http.Request) {
		cors(w); if r.Method == "OPTIONS" { return }
		if r.URL.Query().Get("a") != "disarm" || !useToken(r.URL.Query().Get("t")) {
			http.Error(w, "Lien expiré ou déjà utilisé", 403); return
		}
		oqAction("disarm")
		addEvent(Event{Time: now(), Kind: "alarm", Icon: "shield-check", Title: "Désarmé depuis une notification"})
		w.Write([]byte("Alarme désarmée"))
	})
	// Envoie le résumé quotidien tout de suite (bouton « Tester » de l'appli).
	mux.HandleFunc("/api/summary/test", func(w http.ResponseWriter, r *http.Request) {
		cors(w); if r.Method == "OPTIONS" { return }
		if !authOK(r) { http.Error(w, `{"error":"auth"}`, 401); return }
		go dailySummary()
		w.Write([]byte(`{"ok":true}`))
	})
	// État de santé pour l'appli : capteurs (batterie, joignable) et carte SD.
	mux.HandleFunc("/api/status", func(w http.ResponseWriter, r *http.Request) {
		cors(w); if r.Method == "OPTIONS" { return }
		if !authOK(r) { http.Error(w, `{"error":"auth"}`, 401); return }
		healthMu.Lock(); s := sensorCache; healthMu.Unlock()
		json.NewEncoder(w).Encode(map[string]any{"sensors": s, "disk_pct": diskPct(), "shutter_closed": shutterClosed()})
	})
	// Vider l'historique.
	mux.HandleFunc("/api/history/clear", func(w http.ResponseWriter, r *http.Request) {
		cors(w); if r.Method == "OPTIONS" { return }
		if !authOK(r) { http.Error(w, `{"error":"auth"}`, 401); return }
		histMu.Lock(); hist = nil; os.Remove(histFile); histMu.Unlock()
		w.Write([]byte(`{"ok":true}`))
	})
	// Web app : l'interface de l'appli, servie telle quelle. Pas de cache,
	// pour qu'une mise à jour des fichiers soit prise en compte au lancement.
	files := http.FileServer(http.Dir(wwwDir))
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" && r.Method != "HEAD" { http.Error(w, "method", 405); return }
		w.Header().Set("Cache-Control", "no-cache")
		if strings.HasSuffix(r.URL.Path, ".json") && strings.Contains(r.URL.Path, "manifest") {
			w.Header().Set("Content-Type", "application/manifest+json")
		}
		files.ServeHTTP(w, r)
	})
	fmt.Println("qcompanion API on", apiPort)
	http.ListenAndServe(apiPort, mux)
}

// ---- helpers ----
func now() int64 { return time.Now().Unix() }
func itoa(i int) string { return fmt.Sprintf("%d", i) }
func parseF(s string) float64 { var f float64; fmt.Sscanf(s, "%f", &f); return f }
func typeName(tn string) string {
	switch {
	case strings.Contains(tn, "DWS"): return "Ouverture"
	case strings.Contains(tn, "PIR"): return "Mouvement"
	case strings.Contains(tn, "SRN"): return "Sirène"
	case strings.Contains(tn, "KPD"): return "Clavier"
	}
	return "Capteur"
}
func alarmLabel(s string) string {
	switch s {
	case "disarmed": return "Désarmé"
	case "armed_away": return "Armé — Absence"
	case "armed_night": return "Armé — Nuit"
	case "arming": return "Armement…"
	case "pending": return "Entrée détectée"
	case "triggered": return "ALARME !"
	}
	return s
}

// ---- planificateur (armement auto, cache objectif auto) ----
func oqAction(a string) {
	switch a {
	case "arm_away", "arm_night", "disarm": oqPost("/api/v1/commands/alarm", `{"action":"`+a+`"}`)
	case "shutter_open": oqPost("/api/v1/commands/shutter", `{"open":true}`)
	case "shutter_close": oqPost("/api/v1/commands/shutter", `{"open":false}`)
	}
}
func schedLabel(a string) string {
	switch a {
	case "arm_away": return "Alarme activée (absence)"
	case "arm_night": return "Alarme activée (nuit)"
	case "disarm": return "Alarme désactivée"
	case "shutter_open": return "Cache objectif ouvert"
	case "shutter_close": return "Cache objectif fermé"
	}
	return a
}
func containsInt(a []int, v int) bool { for _, x := range a { if x == v { return true } }; return false }
// dailySummary : bilan des dernières 24 h, batteries, capteurs, carte SD.
func dailySummary() {
	since := now() - 24*3600
	var doors, motions, alarms, clips int
	histMu.Lock()
	for _, e := range hist {
		if e.Time < since { continue }
		switch e.Icon {
		case "door-open": doors++
		case "scan-eye": motions++
		case "siren": alarms++
		}
		if e.Rec != "" { clips++ }
	}
	histMu.Unlock()
	plural := func(n int, s, p string) string { if n > 1 { return itoa(n) + " " + p }; return itoa(n) + " " + s }
	var b strings.Builder
	b.WriteString("Dernières 24 h : " + plural(doors, "ouverture", "ouvertures") + ", " + plural(motions, "mouvement", "mouvements") +
		", " + plural(alarms, "alarme", "alarmes") + ", " + plural(clips, "clip", "clips") + ".\n")
	list := fetchSensors()
	if list == nil { healthMu.Lock(); list = sensorCache; healthMu.Unlock() }
	cfgMu.RLock(); thr := cfg.BatteryLow; cfgMu.RUnlock()
	var low, off []string
	for _, d := range list {
		if bt := asInt(d, "battery"); bt > 0 && bt <= thr { low = append(low, fmt.Sprintf("%s %d %%", sensorName(d), bt)) }
		if r, ok := d["reachable"].(bool); ok && !r { off = append(off, sensorName(d)) }
	}
	if len(list) == 0 {
		b.WriteString("Capteurs : état indisponible.\n")
	} else {
		if len(low) > 0 { b.WriteString("🔋 Batteries faibles : " + strings.Join(low, ", ") + ".\n") } else { b.WriteString("Batteries : OK.\n") }
		if len(off) > 0 { b.WriteString("⚠️ Injoignables : " + strings.Join(off, ", ") + ".\n") } else { b.WriteString("Tous les capteurs répondent.\n") }
	}
	b.WriteString(fmt.Sprintf("Carte SD : %d %% utilisée.", diskPct()))
	tags := "bar_chart"
	if len(low) > 0 || len(off) > 0 { tags = "bar_chart,warning" }
	send(notif{Title: "Résumé du jour", Msg: b.String(), Tags: tags, Prio: "low"})
}

func scheduler() {
	for {
		time.Sleep(20 * time.Second)
		cfgMu.RLock(); scheds := append([]Sched(nil), cfg.Schedules...); hasPass := cfg.AdminPass != ""
		sumOn := cfg.DailySummary; sumAt := cfg.SummaryTime; cfgMu.RUnlock()
		if !hasPass { continue }
		n := time.Now(); hm := n.Format("15:04"); stamp := n.Format("200601021504"); wd := int(n.Weekday())
		if sumOn && hm == sumAt {
			schedMu.Lock(); fired := schedFired["summary"] == stamp; if !fired { schedFired["summary"] = stamp }; schedMu.Unlock()
			if !fired { go dailySummary() }
		}
		for i, s := range scheds {
			if !s.Enabled || s.Time != hm { continue }
			if len(s.Days) > 0 && !containsInt(s.Days, wd) { continue }
			key := fmt.Sprintf("%d|%s|%s", i, s.Action, s.Time)
			schedMu.Lock(); fired := schedFired[key] == stamp; if !fired { schedFired[key] = stamp }; schedMu.Unlock()
			if fired { continue }
			oqAction(s.Action)
			ntfy("Planification", schedLabel(s.Action)+" (automatique)", "alarm_clock")
		}
	}
}

func main() {
	os.MkdirAll(recDir, 0755)
	loadCfg()
	loadHist()
	loadState()
	if list := fetchSensors(); list != nil { for _, d := range list { sensorName(d) } } // mémorise les libellés
	go sseLoop()
	go scheduler()
	go healthLoop()
	go shutterLoop()
	serveAPI()
}
