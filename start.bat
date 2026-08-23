@echo off
cd /d "%~dp0"

if not exist ".venv\Scripts\python.exe" (
  echo Creating the local Python environment...
  python -m venv .venv
)

echo Installing dependencies...
".venv\Scripts\python.exe" -m pip install -r requirements.txt

echo.
echo Stopping a previous Telegram Feed server, if it is already running...
powershell -NoProfile -Command "$serverListener = Get-NetTCPConnection -LocalPort 8000 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1; if ($serverListener) { Stop-Process -Id $serverListener.OwningProcess -Force; Start-Sleep -Milliseconds 350 }"
echo.
echo My Feed is starting on http://myfeed.local:8000
echo The tray icon will appear in the Windows notification area.
echo.
start "" ".venv\Scripts\pythonw.exe" "%~dp0tray_app.py"
exit /b
