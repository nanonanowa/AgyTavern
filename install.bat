@echo off
chcp 65001 >nul
echo.
echo ============================================================
echo   AgyTavern 一键安装向导 (Windows)
echo ============================================================
echo.
where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 未检测到 Node.js。请先前往 https://nodejs.org 安装 Node.js 20+ 后重试。
  echo.
  pause
  exit /b 1
)
node "%~dp0scripts\setup.mjs" install %*
echo.
pause
