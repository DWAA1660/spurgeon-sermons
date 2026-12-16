@echo off
setlocal
powershell -NoProfile -ExecutionPolicy Bypass -Command "irm 'https://raw.githubusercontent.com/DWAA1660/spurgeon-sermons/main/worker/join.ps1' | iex"
pause
