@echo off
cd /d "%~dp0"
start "" http://localhost:8000
python -m http.server 8000 || npx -y serve -l 8000 .
