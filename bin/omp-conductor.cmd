@echo off
node "%~dp0omp-conductor.mjs" %*
exit /b %errorlevel%
