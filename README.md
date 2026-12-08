# Ma Maison — redonner vie à une alarme Qiara

Le cloud Qiara a fermé le **16 octobre 2025**. L'application officielle ne fonctionne plus et le système d'alarme (caméra, détecteurs, sirène, clavier) devenait inutilisable.

Ce dépôt contient de quoi le faire marcher **en 100 % local, sans aucun cloud** :

| Élément | Rôle | Où il tourne |
|---|---|---|
| [OpenQiara](https://github.com/Caligone/openqiara) (projet tiers, + [un petit correctif](#correctif-openqiara-cors)) | Remplace le cloud : capteurs, alarme, vidéo en direct, interface web | Sur la caméra |
| **qcompanion** (`companion/`) | Ajoute historique, clips vidéo, notifications push, santé des capteurs, résumé quotidien | Sur la caméra |
| **Ma Maison** (`app/`) | Application qui pilote le tout : APK Android, ou web app pour iPhone servie par la caméra | Sur le téléphone |

> Chez Qiara, **la caméra est l'unité centrale** : il n'y a pas de boîtier séparé. Tout le logiciel tourne donc sur la caméra elle-même (ARMv7, 2 cœurs, 128 Mo de RAM), sur sa carte SD.

---

## Sommaire

1. [Ce que fait le système](#ce-que-fait-le-système)
2. [Architecture](#architecture)
3. [Installation](#installation)
4. [Le companion (qcompanion)](#le-companion-qcompanion)
5. [L'application Android](#lapplication-android)
6. [Sur iPhone (web app)](#sur-iphone-web-app)
7. [Accès depuis l'extérieur](#accès-depuis-lextérieur)
8. [Correctif OpenQiara (CORS)](#correctif-openqiara-cors)
9. [Pièges rencontrés](#pièges-rencontrés)
10. [Sécurité et vie privée](#sécurité-et-vie-privée)
11. [Licence](#licence)

---

## Ce que fait le système

**Avec OpenQiara seul**
- Vidéo en direct 1080p (H.264 + son), via HLS.
- État des capteurs : ouverture de porte (DWS), mouvement (PIR), sirène (SRN), clavier (KPD).
- Mise en marche / arrêt de l'alarme (absence, nuit), sirène, cache de l'objectif.
- Interface web sur `http://<ip-de-la-caméra>`, protégée par mot de passe.

**Ajouté par le companion**
- 🔔 **Notifications push** (via [ntfy](https://ntfy.sh), gratuit, sans compte) pour une ouverture, un mouvement ou une alarme déclenchée. Chaque type s'active séparément.
- 📷 **Photo jointe** à chaque alerte, pour voir tout de suite qui est passé.
- 🔘 **Boutons dans la notification** : « Voir le direct » et « Désarmer » (lien à usage unique, valable 2 h).
- 🎬 **Clips vidéo automatiques** (20 s par défaut) à chaque détection, consultables et téléchargeables, avec favoris.
- 📜 **Historique** des événements.
- 🔋 **Alerte batterie faible** (seuil réglable, au plus une fois par jour et par capteur).
- 📡 **Alerte capteur injoignable**, puis « de retour » quand il répond à nouveau.
- 📊 **Résumé quotidien** à l'heure choisie : ouvertures, mouvements, alarmes, clips, batteries, capteurs muets, espace sur la carte SD.
- 🙈 **Vie privée** (option) : cache objectif fermé = ni détection, ni clip, ni notification pour les ouvertures et mouvements. L'alarme déclenchée et la santé des capteurs restent signalées. Chaque fermeture/ouverture du cache est notée dans l'historique.
- ⏰ **Plages horaires** : alarme activée ou désactivée automatiquement à heure fixe, selon les jours.
- 🧹 **Nettoyage automatique** : 50 clips maximum, et suppression des plus anciens au-delà d'un pourcentage de la carte SD (80 % par défaut). Les favoris ne sont jamais supprimés.
- ♻️ **Relance automatique** du companion s'il s'arrête.

**Dans l'application Ma Maison**
- Accueil : état de l'alarme, fil d'activité, armement en un geste.
- Caméra en direct, enregistrement manuel.
- Liste et détail des capteurs (batterie, température, état), codes du clavier.
- Scènes (« Je pars », « Vacances »…), planification, réglages de l'alarme et des notifications.
- Historique et clips vidéo.

---

## Architecture

```
            Téléphone (Ma Maison / navigateur / ntfy)
                 │                         ▲
     Wi-Fi maison ou VPN WireGuard         │ notifications push
                 │                         │
┌────────────────▼─────────────────────────┴───────────┐
│ Caméra Qiara (ARMv7, carte SD)                       │
│                                                      │
│  openqiarad :80  ◄──SSE /api/v1/events──  qcompanion │
│   │ API REST + HLS        clips, historique  :8099 ──┼──► ntfy.sh
│   │                                                  │
│   ├── radio DomusRF ──► détecteurs, sirène, clavier  │
│   └── hlcamd (vidéo) ── multicast local 224.0.0.1    │
│         9600 H.264 · 9610 JPEG 1 img/s · 9700 audio  │
└──────────────────────────────────────────────────────┘
```

- **openqiarad** écoute sur le port 80 : API REST (`/api/v1/...`), flux d'événements temps réel (SSE), vidéo HLS (`/stream/...`).
- **qcompanion** écoute sur le port **8099**. Il s'abonne au flux d'événements d'OpenQiara et réagit à chaque changement de capteur.
- La photo des notifications vient du flux JPEG que le logiciel caméra d'origine (`hlcamd`) diffuse déjà en local. Elle ne coûte donc presque rien au processeur.

---

## Installation

### 1. Installer OpenQiara sur la caméra

Suivez la documentation du projet : <https://github.com/Caligone/openqiara>. L'installation se fait sur la carte SD, **sans reflasher** la caméra, et conserve les capteurs déjà appairés.

Conseils :
- **Faites d'abord une image complète de la carte SD** (avec `dd` ou Win32 Disk Imager). C'est votre retour arrière.
- Activez l'accès SSH (clé publique dans `/data/ssh_authorized_keys`). La caméra utilise dropbear, **sans sftp** : pour envoyer un fichier, faites `ssh root@<ip> "cat > /destination" < fichier`.
- Définissez un mot de passe administrateur dans l'interface web.

Puis appliquez le [correctif CORS](#correctif-openqiara-cors) si vous utilisez l'application Android.

### 2. Compiler le companion

Il faut Go (1.22 ou plus récent). Le companion n'utilise que la bibliothèque standard, sans aucune dépendance.

```sh
cd companion
CGO_ENABLED=0 GOOS=linux GOARCH=arm GOARM=7 go build -trimpath -ldflags "-s -w" -o qcompanion .
```

Résultat : un binaire d'environ 7 Mo.

### 3. Installer le companion sur la caméra

```sh
CAM=root@192.168.1.39   # adaptez l'IP

# Binaire, sur la grande partition des enregistrements
ssh $CAM "mkdir -p /media/companion"
ssh $CAM "cat > /media/companion/qcompanion" < companion/qcompanion
ssh $CAM "chmod 755 /media/companion/qcompanion"

# Certificats racine : la caméra n'en a aucun, et sans eux
# l'envoi HTTPS vers ntfy.sh échoue.
ssh $CAM "cat > /data/cacert.pem" < /etc/ssl/certs/ca-certificates.crt

# Interface web (web app iPhone, servie sur le port 8099)
tar -C app/www -cf - . | ssh $CAM "mkdir -p /media/companion/www && tar xf - -C /media/companion/www"

# Lancement au démarrage, avec relance automatique
ssh $CAM "cat > /data/post_boot.sh" < camera/post_boot.sh
ssh $CAM "sh /data/post_boot.sh"
```

`/data/post_boot.sh` est le point d'extension prévu par OpenQiara : il est exécuté à la fin de chaque démarrage, et les mises à jour d'OpenQiara n'y touchent pas.

### 4. Premier démarrage

Ouvrez l'application Ma Maison (ou envoyez la configuration à la main) : à la première connexion, l'application envoie le mot de passe administrateur d'OpenQiara au companion. Celui-ci **le vérifie auprès d'OpenQiara** avant de l'accepter, puis démarre son écoute des capteurs.

Dans l'application : **Réglages → Notifications & enregistrements** → activer les notifications → **Générer** un sujet → suivre « Comment faire ? » pour s'abonner dans l'application ntfy → **Tester**.

### Mettre à jour le companion

```sh
ssh $CAM "cat > /media/companion/qcompanion.new" < companion/qcompanion
ssh $CAM "chmod 755 /media/companion/qcompanion.new && mv /media/companion/qcompanion.new /media/companion/qcompanion && kill \$(pidof qcompanion)"
```

La boucle de `post_boot.sh` relance automatiquement le nouveau binaire en 5 secondes.

---

## Le companion (qcompanion)

Source : [`companion/main.go`](companion/main.go) — Go, bibliothèque standard uniquement.

### Fichiers sur la caméra

| Chemin | Contenu |
|---|---|
| `/media/companion/qcompanion` | Le binaire |
| `/media/companion/qcompanion.log` | Journal (rotation à 1 Mo) |
| `/media/companion/history.jsonl` | Historique (une ligne JSON par événement, 500 gardés en mémoire) |
| `/media/companion/rec/<id>/` | Un clip : segments `.ts`, `index.m3u8`, `meta.json`, `.fav` si favori |
| `/media/companion/www/` | Interface de l'appli, servie sur `http://<caméra>:8099/` (web app iPhone) |
| `/media/companion/state.json` | Dernières alertes batterie envoyées (évite les doublons après redémarrage) |
| `/data/companion.json` | Configuration (contient le mot de passe administrateur : droits 600) |

### Configuration

| Clé | Défaut | Rôle |
|---|---|---|
| `ntfy_server` / `ntfy_topic` / `ntfy_enabled` | `https://ntfy.sh` / — / `false` | Serveur et sujet des notifications |
| `notify_motion` / `notify_door` / `notify_alarm` | `true` | Types d'alertes |
| `notify_snapshot` | `true` | Joindre une photo |
| `notify_actions` | `true` | Boutons « Voir le direct » / « Désarmer » |
| `record_enabled` / `record_seconds` / `retain` | `false` / `20` / `50` | Clips vidéo |
| `disk_max_pct` | `80` | Purge des vieux clips au-delà de ce % de la carte SD |
| `notify_battery` / `battery_low` | `true` / `20` | Alerte batterie faible et son seuil (%) |
| `notify_offline` | `true` | Alerte capteur injoignable / de retour |
| `daily_summary` / `summary_time` | `true` / `20:00` | Résumé quotidien |
| `privacy_shutter` | `false` | Cache fermé = pas de détection, d'enregistrement ni d'alerte (l'état du cache est lu dans `/data/openqiara.json`, qu'OpenQiara n'expose pas par son API) |
| `schedules` | `[]` | Plages horaires : `{"action":"arm_away","time":"22:00","days":[1,2,3,4,5],"enabled":true}` — actions `arm_away`, `arm_night`, `disarm`, `shutter_open`, `shutter_close` ; jours 0 = dimanche … 6 = samedi, vide = tous les jours |

Une mise à jour de la configuration **fusionne** avec l'existante : un champ absent garde sa valeur. Une ancienne version de l'application ne peut donc pas effacer les réglages plus récents.

### API (port 8099)

Toutes les routes sauf `/api/health` et `/api/quick` exigent l'authentification HTTP Basic `admin:<mot de passe OpenQiara>`.

| Méthode | Route | Rôle |
|---|---|---|
| GET | `/` | Interface de l'appli (web app) |
| GET | `/api/health` | Le companion répond-il ? |
| GET / PUT | `/api/config` | Lire / modifier la configuration (le mot de passe n'est jamais renvoyé) |
| GET | `/api/status` | Capteurs (batterie, joignable), % de la carte SD et état du cache (`shutter_closed`) |
| GET | `/api/history` | Historique, du plus récent au plus ancien |
| POST | `/api/history/clear` | Vider l'historique |
| GET | `/api/recordings` | Liste des clips |
| GET | `/api/rec/<id>/index.m3u8` | Lecture d'un clip (HLS) |
| GET | `/api/rec/<id>/download` | Téléchargement d'un clip (un seul fichier `.ts`) |
| POST | `/api/recordings/fav?id=…&fav=1` | Marquer / retirer un favori |
| POST | `/api/recordings/delete?id=…` | Supprimer un clip |
| POST | `/api/record` | Lancer un enregistrement manuel |
| POST | `/api/ntfy/test` | Envoyer une alerte de test (avec photo et boutons) |
| POST | `/api/summary/test` | Envoyer le résumé quotidien tout de suite |
| POST | `/api/quick?a=disarm&t=<jeton>` | Bouton « Désarmer » des notifications (jeton à usage unique, 2 h) |

### Fonctionnement interne

- **Événements** : abonnement permanent à `GET /api/v1/events` (SSE) d'OpenQiara, reconnexion automatique.
- **Anti-rebond** : un même capteur ne déclenche pas plus d'un clip toutes les 30 secondes.
- **Notification d'abord, clip ensuite** : l'alerte part immédiatement, l'enregistrement tourne en arrière-plan.
- **Clips** : le companion copie les segments du flux HLS d'OpenQiara pendant la durée voulue, puis écrit une playlist « VOD ». Un segment encore vide (en cours d'écriture) est ignoré et récupéré au passage suivant.
- **Photo** : lecture d'une image sur le multicast local `224.0.0.1:9610` (JPEG 1280×720, une par seconde), reconstituée à partir de ses fragments UDP.
- **Santé des capteurs** : relevé de `/api/v1/sensors` toutes les 10 minutes, en plus des événements temps réel. C'est OpenQiara qui décide qu'un capteur est injoignable, avec un délai adapté à chaque type de capteur ; le companion relaie l'information.
- **ntfy** : tous les champs (titre, message, boutons) passent en paramètres d'URL, ce qui évite les problèmes d'accents dans les en-têtes HTTP. Le corps de la requête ne transporte que la photo. Si l'envoi avec photo échoue, la notification repart sans photo.

---

## L'application Android

Application [Capacitor 6](https://capacitorjs.com) : une interface web (`app/www/`, HTML/CSS/JS sans framework, lecteur [hls.js](https://github.com/video-dev/hls.js)) emballée dans une application Android (`app/android/`).

### Installer

Téléchargez `MaMaison-1.2.apk` depuis la page **[Releases](../../releases)**, puis installez-la en autorisant les sources inconnues. Au premier lancement, indiquez l'adresse de la caméra et le mot de passe administrateur.

### Compiler soi-même

Prérequis : Node.js, JDK 17, SDK Android.

```sh
cd app
npm install
npx cap copy android
cd android
./gradlew assembleRelease
```

APK produite : `app/android/app/build/outputs/apk/release/`.

**Signature** : créez votre propre clé, puis copiez `keystore.properties.example` en `keystore.properties` et remplissez-le. Sans ce fichier, l'APK n'est pas signée.

```sh
keytool -genkeypair -v -keystore mamaison.jks -alias mamaison -keyalg RSA -keysize 2048 -validity 10000
```

> ⚠️ Conservez précieusement votre clé : toute mise à jour doit être signée avec **la même clé**, sinon Android refuse de l'installer par-dessus l'ancienne version. L'APK publiée ici est signée avec la clé de l'auteur : pour passer à une version que vous compilez vous-même, il faudra désinstaller l'application au préalable.

Sous Windows, dans `local.properties` et `keystore.properties`, écrivez les chemins avec des `/` : le `\` est interprété comme un caractère d'échappement.

---

## Sur iPhone (web app)

Une APK ne s'installe pas sur iPhone, et une vraie appli iOS demanderait un Mac et un abonnement développeur Apple (sinon elle expire tous les 7 jours). La solution retenue : **le companion sert lui-même l'interface de l'appli**, que l'on ajoute à l'écran d'accueil. Elle s'ouvre alors en plein écran, avec son icône, comme une appli normale. C'est gratuit, sans expiration, et la mise à jour se fait en remplaçant les fichiers sur la caméra.

**Installer sur l'iPhone**
1. Connectez l'iPhone au Wi-Fi de la maison (ou activez le VPN WireGuard).
2. Dans **Safari**, ouvrez `http://<ip-de-la-caméra>:8099`.
3. Bouton **Partager** → **Sur l'écran d'accueil** → **Ajouter**.
4. Ouvrez « Ma Maison » depuis l'écran d'accueil. L'adresse de la caméra est déjà remplie : entrez le mot de passe administrateur une fois.

**Notifications** : installez l'application **ntfy** depuis l'App Store et abonnez-vous au même sujet que sur Android (serveur ntfy.sh).

**Bon à savoir**
- La vidéo en direct et les clips demandent **iOS 17.1 ou plus récent**.
- Comme l'APK, la web app ne fonctionne qu'à la maison ou avec le VPN : c'est la caméra qui la sert.
- La web app garde ses propres réglages, séparés de Safari : il faut se connecter une fois depuis l'icône.

**Installer ou mettre à jour les fichiers sur la caméra**

```sh
tar -C app/www -cf - . | ssh $CAM "rm -rf /media/companion/www && mkdir -p /media/companion/www && tar xf - -C /media/companion/www"
```

Le companion sert le dossier `/media/companion/www` sur `/` (sans cache, pour que les mises à jour soient prises en compte au lancement). L'appli communique ensuite avec OpenQiara sur le port 80 : le [correctif CORS](#correctif-openqiara-cors) est donc nécessaire ici aussi.

---

## Accès depuis l'extérieur

Il n'y a volontairement **aucun cloud**. Pour piloter l'alarme hors de chez vous, le plus simple est un **VPN vers votre box** :

- **Freebox** : Paramètres → Serveur VPN → WireGuard → créer un utilisateur, puis scanner le QR code dans l'application [WireGuard](https://www.wireguard.com/install/). Mettez le « keepalive » à 25 secondes.
- Avec le VPN activé, l'application et `http://<ip-de-la-caméra>` fonctionnent exactement comme à la maison.

Les **notifications ntfy**, elles, arrivent partout, même sans VPN : c'est la caméra qui les envoie vers ntfy.sh. En revanche, les boutons « Voir le direct » et « Désarmer » ont besoin du réseau local ou du VPN.

---

## Correctif OpenQiara (CORS)

Fichier : [`openqiara-patch/0001-cors-authorization-et-stream.patch`](openqiara-patch/0001-cors-authorization-et-stream.patch), appliqué sur OpenQiara `v0.1.0-rc.28` (commit `180afbf`).

**Problème.** L'application Android s'exécute depuis l'origine `http://localhost`. Ses requêtes vers la caméra sont donc « cross-origin » et le système Android envoie d'abord une requête de vérification (`OPTIONS`). OpenQiara :
1. ne listait pas l'en-tête `Authorization` dans `Access-Control-Allow-Headers`, ce qui bloquait toutes les requêtes authentifiées (l'application affichait « Caméra injoignable » alors que le navigateur fonctionnait) ;
2. ne répondait pas à `OPTIONS` sur `/stream/` (erreur 405), ce qui empêchait la lecture de la vidéo dans l'application.

**Appliquer et compiler** (OpenQiara utilise CGO : compilation croisée avec [zig](https://ziglang.org)) :

```sh
git clone https://github.com/Caligone/openqiara && cd openqiara
git checkout 180afbf
git apply ../openqiara-patch/0001-cors-authorization-et-stream.patch
CGO_ENABLED=1 CC="zig cc -target arm-linux-gnueabihf.2.30" GOOS=linux GOARCH=arm GOARM=7 \
  go build -trimpath -ldflags "-s -w" -o openqiarad ./cmd/openqiarad
upx --best --lzma openqiarad   # optionnel : ~4 Mo au lieu de ~12
```

**Déployer** : sauvegardez l'original, envoyez le binaire dans `/data/openqiarad.new`, vérifiez avec `/data/openqiarad.new -version`, remplacez `/data/openqiarad`, puis tuez le processus : le script de démarrage d'OpenQiara le relance en moins de 10 secondes.

> Une mise à jour automatique d'OpenQiara remplacerait ce binaire. Il faudrait alors réappliquer le correctif, ou attendre qu'il soit intégré au projet.

---

## Pièges rencontrés

- **Aucun certificat racine sur la caméra** → tout appel HTTPS sortant échoue. Solution : déposer `/data/cacert.pem` et lancer le companion avec `SSL_CERT_FILE=/data/cacert.pem` (c'est ce que fait `post_boot.sh`).
- **Le type de capteur** est dans le champ `type` des événements (`PIR`, `DWS`, `SRN`, `KPD`), pas dans `type_name`, qui est vide.
- **Les événements temps réel ne contiennent pas le nom donné au capteur** : le companion le récupère via `/api/v1/sensors`.
- **Segments HLS vides** : un segment copié pendant son écriture fait 0 octet et casse la lecture. Il faut le rejeter et le récupérer au passage suivant.
- **Fichiers effacés au démarrage** : des fichiers écrits sur la partition `/data` depuis un PC peuvent être supprimés par la vérification du système de fichiers au démarrage suivant (`e2fsck`). Dans ce cas, renvoyez-les par SSH une fois la caméra démarrée.
- **Charge système toujours autour de 17** : c'est normal. Une quinzaine de tâches du pilote vidéo attendent en permanence la prochaine image dans un état qui compte dans la charge, sans consommer de processeur (en réalité 80 à 85 % du processeur reste libre).

---

## Sécurité et vie privée

- **Gardez votre sujet ntfy secret** : toute personne qui le connaît peut lire vos notifications. L'application en génère un aléatoire.
- **Les photos jointes transitent par ntfy.sh**, qui les garde quelques heures. Si cela vous gêne, désactivez « Joindre une photo », ou [hébergez votre propre serveur ntfy](https://docs.ntfy.sh/install/) et indiquez son adresse dans `ntfy_server`.
- Le bouton **« Désarmer »** utilise un jeton aléatoire, à usage unique, valable 2 heures, et ne fonctionne que depuis le réseau local ou le VPN.
- Les API de la caméra sont en **HTTP non chiffré** sur le réseau local : n'exposez jamais les ports 80 et 8099 sur Internet. Passez par le VPN.
- Ne publiez jamais : la clé de signature de l'APK, les clés SSH, l'image de la carte SD (elle contient le mot de passe Wi-Fi), le QR code collé sous la caméra.

---

## Licence

Code de ce dépôt sous licence [MIT](LICENSE).

OpenQiara est un projet distinct de [Caligone](https://github.com/Caligone/openqiara), sous licence MIT ; seul un correctif (patch) en est distribué ici.

Projet indépendant, sans lien avec Qiara ni Free. Qiara est une marque de ses propriétaires respectifs.
