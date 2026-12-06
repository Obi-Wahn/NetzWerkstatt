#!/bin/sh
# Startet die NetzWerkstatt aus dem Ordner, in dem dieses Skript liegt.
# Wählt das Programm passend zum Prozessor: PC (x86_64) oder Raspberry Pi (ARM).
cd "$(dirname "$0")" || exit 1
case "$(uname -m)" in
  aarch64|arm64) PROGRAMM=./netzwerkstatt-arm64 ;;
  armv7l|armv6l|armhf|arm) PROGRAMM=./netzwerkstatt-arm ;;
  *) PROGRAMM=./netzwerkstatt ;;
esac
if [ ! -f "$PROGRAMM" ]; then
  echo "Für diesen Prozessor ($(uname -m)) fehlt das Programm $PROGRAMM."
  echo "Bitte das neueste Paket NetzWerkstatt-Linux.tar.gz herunterladen."
  read -r _
  exit 1
fi
if [ ! -x "$PROGRAMM" ]; then
  chmod +x "$PROGRAMM" 2>/dev/null || {
    echo "Das Programm konnte nicht ausführbar gemacht werden."
    echo "Bitte den Ordner an einen Ort kopieren, an dem du schreiben darfst."
    read -r _
    exit 1
  }
fi
exec "$PROGRAMM" "$@"
