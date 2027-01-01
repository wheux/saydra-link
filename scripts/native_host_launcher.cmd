@echo off
setlocal
set "PYTHONUTF8=1"
set "PYTHONIOENCODING=utf-8"
set "TMP=D:\ListeningHelper\data\tmp"
set "TEMP=D:\ListeningHelper\data\tmp"
cd /d "D:\ListeningHelper"
"D:\ListeningHelper\.venv\Scripts\python.exe" -u -m host.native_host
