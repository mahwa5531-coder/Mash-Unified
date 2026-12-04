@echo off
set "BIN_DIR=%~dp0"
setlocal
if not defined LOCALAPPDATA set "LOCALAPPDATA=%USERPROFILE%\AppData\Local"
set "MASH_PY_ENV=%LOCALAPPDATA%\LedgerVouch\python_env"
if not exist "%MASH_PY_ENV%" mkdir "%MASH_PY_ENV%" 2>nul

rem ponytail: --python points uv at bundled python.exe so it never hunts for system Python
rem In frozen build: bin/ is under _internal\nexau\bin, python.exe is at connector\python.exe (3 levels up)
set "BUNDLED_PY=%BIN_DIR%..\..\..\python.exe"
if not exist "%BUNDLED_PY%" set "BUNDLED_PY=%BIN_DIR%..\python.exe"
if exist "%BUNDLED_PY%" (
    set "UV_PYTHON=%BUNDLED_PY%"
)
set "UV_PYTHON_DOWNLOADS=never"

if /i "%~1"=="install" (
    for /f "tokens=1* delims= " %%a in ("%*") do (
        "%BIN_DIR%uv.exe" pip install --target "%MASH_PY_ENV%" %%b
    )
    exit /b %ERRORLEVEL%
) else (
    "%BIN_DIR%uv.exe" pip %*
    exit /b %ERRORLEVEL%
)
