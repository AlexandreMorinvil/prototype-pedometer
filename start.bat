@echo off
cd /d "%~dp0"
start "" http://localhost:4322
node server.js
