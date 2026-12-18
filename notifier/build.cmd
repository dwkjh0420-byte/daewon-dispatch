@echo off
rem Daewon dispatch center PC app - builds DaewonAlarm.exe with the C# compiler that ships with Windows (.NET Framework 4).
rem Needs Microsoft.Web.WebView2.Core.dll, Microsoft.Web.WebView2.WinForms.dll and WebView2Loader.dll (x64) in this folder.
setlocal
cd /d "%~dp0"
set "CSC=%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if not exist "%CSC%" (
  echo .NET Framework 4 compiler csc.exe was not found.
  pause
  exit /b 1
)
"%CSC%" /nologo /codepage:65001 /target:winexe /platform:x64 /optimize+ /win32icon:DaewonAlarm.ico /out:DaewonAlarm.exe /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.Web.Extensions.dll /r:System.Security.dll /r:Microsoft.Web.WebView2.Core.dll /r:Microsoft.Web.WebView2.WinForms.dll DaewonAlarm.cs
if errorlevel 1 (
  echo Build failed.
  pause
  exit /b 1
)
echo Built: %~dp0DaewonAlarm.exe
pause
