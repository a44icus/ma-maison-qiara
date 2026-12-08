#!/bin/sh
# Démarrage auto du compagnon (historique, enregistrements, notifications ntfy).
# Relancé automatiquement s'il s'arrête (plantage, kill pour mise à jour).
export SSL_CERT_FILE=/data/cacert.pem
if [ -x /media/companion/qcompanion ]; then
    (
        while :; do
            L=/media/companion/qcompanion.log
            [ -f "$L" ] && [ "$(wc -c < "$L")" -gt 1048576 ] && mv -f "$L" "$L.old"
            /media/companion/qcompanion >> "$L" 2>&1
            echo "[boot] qcompanion exited ($?) at $(date -Iseconds 2>/dev/null || date), restarting" >> "$L"
            sleep 5
        done
    ) </dev/null >/dev/null 2>&1 &
fi
