@echo off
REM dictate.cmd - record from the mic, transcribe locally with whisper.cpp.
REM Recorder of the voice package. Settings: VOICE_* (or the older PI_DICTATE_* / TA_DICTATE_*).
REM Windows counterpart of dictate.cmd.sh (macOS/AVFoundation).
REM
REM Usage:
REM   dictate.cmd start        begin recording (backgrounds ffmpeg, returns)
REM   dictate.cmd stop         stop recording, print transcript on stdout
REM   dictate.cmd cancel       stop recording, discard audio
REM   dictate.cmd once [secs]  record N seconds (default 8), print transcript
REM   dictate.cmd file <path>  transcribe an existing audio/video file
REM   dictate.cmd doctor       show diagnostics
REM
REM Env:
REM   PI_DICTATE_MIC     dshow device name substring (default: Microphone (USB Audio))
REM   PI_DICTATE_MODEL   ggml model path
REM   PI_DICTATE_LANG    spoken language, "auto" to detect
setlocal EnableDelayedExpansion

set "STATE=%TEMP%\pi-dictate"
if not exist "%STATE%" mkdir "%STATE%"
set "AUDIO=%STATE%\rec.wav"
set "PIDFILE=%STATE%\ffmpeg.pid"
set "OUTTXT=%STATE%\out.txt"

for %%V in (MIC LANG MODEL) do (
  if defined VOICE_%%V call set "PI_DICTATE_%%V=%%VOICE_%%V%%"
  if defined TA_DICTATE_%%V call set "PI_DICTATE_%%V=%%TA_DICTATE_%%V%%"
)
set "MODEL=%PI_DICTATE_MODEL%"
if "%MODEL%"=="" set "MODEL=%USERPROFILE%\.cache\whisper\ggml-large-v3-turbo-q5_0.bin"
set "MICNAME=%PI_DICTATE_MIC%"
if "%MICNAME%"=="" (
  echo dictate.cmd: set VOICE_MIC to your microphone's name ^(see: dictate.cmd doctor^) 1>&2
  if /i not "%~1"=="doctor" exit /b 2
)
set "LANG=%PI_DICTATE_LANG%"
if "%LANG%"=="" set "LANG=auto"

set "WHISPER=%USERPROFILE%\bin\whisper\whisper-cli.exe"
set "FFMPEG=ffmpeg"

set "CMD=%~1"
if "%CMD%"=="" set "CMD=once"

if /i "%CMD%"=="start"    goto :start
if /i "%CMD%"=="stop"     goto :stop
if /i "%CMD%"=="cancel"   goto :cancel
if /i "%CMD%"=="once"     goto :once
if /i "%CMD%"=="file"     goto :file
if /i "%CMD%"=="doctor"   goto :doctor
echo dictate.cmd: usage: dictate.cmd {start^|stop^|cancel^|once [secs]^|file ^<path^>^|doctor} 1>&2
exit /b 1

:start
REM Clear any stale pidfile, then launch ffmpeg detached.
if exist "%PIDFILE%" del "%PIDFILE%" >nul 2>&1
if exist "%AUDIO%" del "%AUDIO%" >nul 2>&1
REM -flush_packets 1 forces the WAV header/data out continuously, so a hard
REM termination still leaves usable audio.
start "" /b %FFMPEG% -hide_banner -loglevel error -y -f dshow -i audio="%MICNAME%" -ac 1 -ar 16000 -c:a pcm_s16le -flush_packets 1 "%AUDIO%"
REM Give ffmpeg a moment to open the device and write the header.
powershell -NoProfile -Command "Start-Sleep -Milliseconds 400" >nul 2>&1
powershell -NoProfile -Command "(Get-CimInstance Win32_Process -Filter \"Name='ffmpeg.exe'\" | Sort-Object CreationDate -Descending | Select-Object -First 1).ProcessId" > "%PIDFILE%" 2>nul
set /p PID=<"%PIDFILE%"
if "%PID%"=="" (
  echo dictate.cmd: could not open microphone "%MICNAME%" 1>&2
  exit /b 1
)
exit /b 0

:stop
if exist "%PIDFILE%" (
  set /p PID=<"%PIDFILE%"
  if not "!PID!"=="" (
    REM Kill softly first so ffmpeg flushes the WAV header; taskkill alone can
    REM leave a zero-byte file. CloseMainWindow / CTRL_C are unavailable for a
    REM detached console process, so pause briefly then terminate.
    powershell -NoProfile -Command "$p=Get-Process -Id !PID! -ErrorAction SilentlyContinue; if($p){ Start-Sleep -Milliseconds 150; Stop-Process -Id !PID! -ErrorAction SilentlyContinue }" >nul 2>&1
    powershell -NoProfile -Command "Start-Sleep -Milliseconds 700" >nul 2>&1
  )
  del "%PIDFILE%" >nul 2>&1
)
goto :transcribe

:cancel
if exist "%PIDFILE%" (
  set /p PID=<"%PIDFILE%"
  if not "!PID!"=="" taskkill /PID !PID! >nul 2>&1
  del "%PIDFILE%" >nul 2>&1
)
if exist "%AUDIO%" del "%AUDIO%" >nul 2>&1
echo cancelled 1>&2
exit /b 0

:once
set "SECS=%~2"
if "%SECS%"=="" set "SECS=8"
call "%~f0" start || exit /b 1
powershell -NoProfile -Command "Start-Sleep -Seconds %SECS%" >nul 2>&1
call "%~f0" stop
exit /b %ERRORLEVEL%

:file
set "SRC=%~2"
if "%SRC%"=="" (
  echo dictate.cmd: no file given 1>&2
  exit /b 1
)
if not exist "%SRC%" (
  echo dictate.cmd: no such file: %SRC% 1>&2
  exit /b 1
)
set "AUDIO=%STATE%\file.wav"
%FFMPEG% -hide_banner -loglevel error -y -i "%SRC%" -ac 1 -ar 16000 -c:a pcm_s16le "%AUDIO%" || (
  echo dictate.cmd: could not decode audio: %SRC% 1>&2
  exit /b 1
)
goto :transcribe

:transcribe
if not exist "%AUDIO%" (
  echo dictate.cmd: no audio recorded 1>&2
  exit /b 1
)
for %%A in ("%AUDIO%") do set "ASIZE=%%~zA"
if "%ASIZE%"=="0" (
  REM A very short capture is not an error: report an empty transcript.
  exit /b 0
)
if not exist "%WHISPER%" (
  echo dictate.cmd: whisper-cli not found at %WHISPER% 1>&2
  exit /b 1
)
if not exist "%MODEL%" (
  echo dictate.cmd: model missing: %MODEL% 1>&2
  exit /b 1
)
if exist "%OUTTXT%" del /f /q "%OUTTXT%" >nul 2>&1
set "OF=%STATE%\out_%RANDOM%"
"%WHISPER%" -m "%MODEL%" -f "%AUDIO%" -otxt -of "!OF!" -l %LANG% -nt -np >"%STATE%\whisper_%RANDOM%.log" 2>&1
set "OUTTXT=!OF!.txt"
if not exist "%OUTTXT%" (
  echo dictate.cmd: transcription failed 1>&2
  exit /b 1
)
REM Normalise the transcript via clean.ps1 (installed next to this script).
REM It also writes last.txt, which the voice extension reads when stdout is lost.
set "CLEAN=%~dp0clean.ps1"
if not exist "%CLEAN%" (
  echo dictate.cmd: clean.ps1 missing at %CLEAN% 1>&2
  exit /b 1
)
powershell -NoProfile -ExecutionPolicy Bypass -File "%CLEAN%" -In "!OUTTXT!"
exit /b 0

:doctor
echo whisper: %WHISPER% %WHISPER_CHECK%
if exist "%WHISPER%" (echo   status: ok) else (echo   status: MISSING)
echo model:   %MODEL%
if exist "%MODEL%" (echo   status: ok) else (echo   status: MISSING)
echo mic:     %MICNAME%
echo state:   %STATE%
echo available audio devices:
%FFMPEG% -hide_banner -list_devices true -f dshow -i dummy 2>&1 | findstr /i "(audio)"
exit /b 0
