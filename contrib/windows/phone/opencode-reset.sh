#!/system/bin/sh
TAG=OpenCodeReset
log -t $TAG "script start uid=$(id -u) date=$(date '+%F %T')"
export RISH_APPLICATION_ID=com.arlosoft.macrodroid
OUT=$(/system/bin/app_process -Djava.class.path=/data/local/tmp/rish_shizuku.dex /system/bin --nice-name=rish rikka.shizuku.shell.ShizukuShellLoader -c "svc data disable; sleep 1; svc data enable" 2>&1)
RC=$?
log -t $TAG "app_process rc=$RC out=$OUT"
