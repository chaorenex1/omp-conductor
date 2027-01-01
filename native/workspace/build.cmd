@echo off
setlocal
set "VSCMD_SKIP_SENDTELEMETRY=1"
if /i "%VSCMD_ARG_TGT_ARCH%"=="x64" goto :sdk
set "VSWHERE=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
if not exist "%VSWHERE%" goto :compiler_missing
for /f "usebackq delims=" %%V in (`"%VSWHERE%" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -find VC\Auxiliary\Build\vcvars64.bat`) do set "VCVARS=%%V"
if not defined VCVARS goto :compiler_missing
call "%VCVARS%" >nul || exit /b 1

:sdk
for /f "tokens=2,*" %%A in ('reg query HKLM\SOFTWARE\WinFsp /v InstallDir /reg:32 2^>nul') do if "%%A"=="REG_SZ" set "WINFSP=%%B"
if not defined WINFSP goto :sdk_missing
if not exist "%WINFSP%\inc\winfsp\winfsp.h" goto :sdk_missing
if not exist "%~dp0build\" mkdir "%~dp0build" || exit /b 1
pushd "%~dp0build" || exit /b 1
cl /nologo /std:c++17 /EHsc /W4 /O2 /MT /utf-8 /DNOMINMAX /I"%WINFSP%\inc" ..\main.cpp ..\winfsp.cpp ..\core.cpp /Fe:omp-workspace.exe /link advapi32.lib bcrypt.lib shell32.lib ole32.lib
set "RESULT=%ERRORLEVEL%"
popd
exit /b %RESULT%

:compiler_missing
>&2 echo Microsoft Visual Studio x64 C++ Build Tools are required to build the workspace provider.
exit /b 1

:sdk_missing
>&2 echo WinFsp 2.x with the Developer feature is required to build the workspace provider.
exit /b 1
