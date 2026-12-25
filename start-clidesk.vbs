' CLI-desk now manages Strata/Hindsight itself (services panel in-app),
' so no service pre-start here. All ASCII to avoid WSH encoding issues.
Set sh = CreateObject("WScript.Shell")
sh.Run "cmd /c cd /d E:\Workstation\01-apps\CLI-desk && npm start", 0, False