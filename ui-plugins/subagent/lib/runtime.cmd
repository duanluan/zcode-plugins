#!/bin/sh
# POSIX 侧运行时启动器（Windows 的 cmd 用同目录 runtime-win.cmd——两个原生文件各管
# 一个平台；在 Git Bash 里要用 sh 调本文件，直接执行会被当成批处理交给 cmd）。
# 用法：sh runtime.cmd <目标脚本> [额外参数…]
# 运行时查找顺序：PATH 里的 node → 常见安装位置（nvm/volta/conda 等）→
# ZCode 自带运行时（ELECTRON_RUN_AS_NODE=1）。全部找不到时退出 127。
TARGET="$1"
[ -n "$TARGET" ] || exit 127
shift
NODE_BIN=""
if command -v node >/dev/null 2>&1; then
  NODE_BIN=$(command -v node)
else
  # 版本目录取版本号最大者：目录字典序会选中 v10、v8 这类旧版本
  nvm_dir=$(
    for d in "${HOME:-}"/.nvm/versions/node/*; do
      [ -x "$d/bin/node" ] && printf '%s\n' "${d##*/}"
    done | sort -V | tail -n 1
  )
  if [ -n "$nvm_dir" ]; then
    NODE_BIN="${HOME:-}/.nvm/versions/node/$nvm_dir/bin/node"
  fi
  if [ -z "$NODE_BIN" ]; then
    for c in /usr/local/bin/node /usr/bin/node /opt/homebrew/bin/node \
             "${HOME:-}/.local/bin/node" "${HOME:-}/miniforge3/bin/node" \
             "${HOME:-}/miniconda3/bin/node" "${HOME:-}/.volta/bin/node"; do
      if [ -x "$c" ]; then NODE_BIN="$c"; break; fi
    done
  fi
fi
if [ -n "$NODE_BIN" ]; then
  exec "$NODE_BIN" "$TARGET" "$@"
fi
for z in /opt/ZCode/zcode /usr/lib/zcode/zcode /usr/share/zcode/zcode \
         "${HOME:-}/.local/share/ZCode/zcode" \
         "/Applications/ZCode.app/Contents/MacOS/ZCode"; do
  if [ -x "$z" ]; then
    ELECTRON_RUN_AS_NODE=1 exec "$z" "$TARGET" "$@"
  fi
done

# 走到这里还没找到：Linux、macOS 已经无解。Git Bash 里（Windows 上装了 Git 时 ZCode 用它
# 执行命令）ZCode 是个 exe，上面的路径都不是，按 Windows 的安装位置接着找
case "$(uname -s 2>/dev/null)" in
  MINGW*|MSYS*|CYGWIN*) ;;
  *) exit 127 ;;
esac

# 第一个参数是 Windows 写法的安装目录（或 ZCode.exe 的完整路径），那里有 ZCode.exe 就用它，
# 其余参数原样传给脚本。调用时必须把脚本参数一起传进来：函数不带参数被调用时，Git Bash 的
# sh 里 "$@" 是空的，不会继承外面的参数（dash 会继承，两种都要能跑）
try_zcode() {
  cand=$1
  shift
  [ -n "$cand" ] || return 1
  if command -v cygpath >/dev/null 2>&1; then
    p=$(cygpath -u "$cand" 2>/dev/null) || return 1
  else
    p=$cand
  fi
  case "$p" in
    *[Zz][Cc]ode.exe) ;;
    *) p="$p/ZCode.exe" ;;
  esac
  if [ -f "$p" ]; then
    ELECTRON_RUN_AS_NODE=1 exec "$p" "$TARGET" "$@"
  fi
  return 1
}
try_zcode "${LOCALAPPDATA:-}\Programs\ZCode" "$@"
try_zcode "${PROGRAMFILES:-}\ZCode" "$@"
try_zcode "${ProgramW6432:-}\ZCode" "$@"
try_zcode "C:\Program Files\ZCode" "$@"

# 安装时选了别的目录：卸载信息里 ZCode 那一条记着安装位置。条目名是随机编号，只能按
# 显示名称搜；搜出来的第一条不一定是 ZCode，逐条试到那个目录下真有 ZCode.exe 为止
if command -v reg.exe >/dev/null 2>&1; then
  list=$(mktemp 2>/dev/null) || list="${TMPDIR:-/tmp}/subagent-launcher.$$"
  for hive in HKCU HKLM; do
    reg.exe query "$hive\Software\Microsoft\Windows\CurrentVersion\Uninstall" //s //f ZCode //d 2>/dev/null \
      | tr -d '\r' | sed -n 's/^[[:space:]]*InstallLocation[[:space:]]*REG_[A-Z_]*[[:space:]]*//p' > "$list"
    # 从文件读、循环留在当前 shell 里，exec 才能替换掉本进程
    while IFS= read -r cand; do
      try_zcode "$cand" "$@"
    done < "$list"
  done
  rm -f "$list"
fi
exit 127
