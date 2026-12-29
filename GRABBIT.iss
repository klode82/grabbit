; Windows installer (Inno Setup 6). Built by:  python build.py --installer
; AppVersion is passed in by build.py.

[Setup]
; Never change AppId: it is how an upgrade finds the previous installation.
AppId={{8C1F6E0A-3B7D-4E52-9A41-6D2B5F0C7E93}
AppName=GRABBIT
AppVersion={#AppVersion}
AppPublisher=aurigalab
AppPublisherURL=https://github.com/klode82/grabbit
DefaultDirName={autopf}\GRABBIT
DisableProgramGroupPage=yes
; Per-user install, no administrator prompt.
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
LicenseFile=LICENSE
SetupIconFile=assets\icon.ico
UninstallDisplayIcon={app}\GRABBIT.exe
OutputDir=dist
OutputBaseFilename=GRABBIT-{#AppVersion}-windows-x64-setup
Compression=lzma2
SolidCompression=yes
WizardStyle=modern

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; Flags: unchecked

[InstallDelete]
; Drop the previous version's bundle so old modules don't linger after an upgrade.
Type: filesandordirs; Name: "{app}\_internal"

[Files]
Source: "dist\GRABBIT\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\GRABBIT"; Filename: "{app}\GRABBIT.exe"
Name: "{autodesktop}\GRABBIT"; Filename: "{app}\GRABBIT.exe"; Tasks: desktopicon

[Run]
Filename: "{app}\GRABBIT.exe"; Description: "{cm:LaunchProgram,GRABBIT}"; Flags: nowait postinstall skipifsilent
