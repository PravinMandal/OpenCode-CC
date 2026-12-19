#!/system/bin/sh
# Restart shizuku_server if it dies. Runs as shell (uid 2000), started via adb.
while true; do
  if ! ps -A | grep -q "[s]hizuku_server"; then
    DIR=$(pm path moe.shizuku.privileged.api | tr -d '\r' | sed 's/package://; s#/base.apk##')
    nohup "$DIR/lib/arm64/libshizuku.so" >/dev/null 2>&1 &
    log -t ShizukuWatchdog "restarted shizuku_server"
  fi
  sleep 30
done
