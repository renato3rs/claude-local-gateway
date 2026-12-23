#define MyAppName "Claude Local Gateway"
#define MyAppVersion "1.0.0"
#define MyAppPublisher "Renato"
#define MyAppExeName "start-gateway.bat"

[Setup]
AppId={{8F4E2D9C-4A11-4E53-9B88-C12A9D31F001}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppPublisher={#MyAppPublisher}
DefaultDirName={localappdata}\ClaudeLocalGateway
DefaultGroupName={#MyAppName}
DisableProgramGroupPage=yes
OutputDir=..\dist
OutputBaseFilename=ClaudeLocalGateway-Setup
SetupIconFile=..\gateway.ico
UninstallDisplayIcon={app}\gateway.ico
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
PrivilegesRequired=lowest

[Languages]
Name: "portuguese"; MessagesFile: "compiler:Languages\BrazilianPortuguese.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"

[Files]
Source: "..\server.mjs"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\anthropic-bridge.mjs"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\openai-bridge.mjs"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\llama-manager.mjs"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\metrics.mjs"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\providers.mjs"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\ui.html"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\start-gateway.bat"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\tray.ps1"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\gateway.ico"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\README.md"; DestDir: "{app}"; Flags: ignoreversion
Source: "setup-deps.ps1"; DestDir: "{app}\installer"; Flags: ignoreversion

[Icons]
Name: "{group}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; WorkingDir: "{app}"; IconFilename: "{app}\gateway.ico"
Name: "{autodesktop}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; WorkingDir: "{app}"; IconFilename: "{app}\gateway.ico"; Tasks: desktopicon

[Run]
Filename: "powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""{app}\installer\setup-deps.ps1"" -AppDir ""{app}"" -ModelsDir ""{code:GetModelsDir}"""; StatusMsg: "Instalando Node.js, llama.cpp e configurando pasta de modelos..."; Flags: waituntilterminated
Filename: "{app}\{#MyAppExeName}"; Description: "Iniciar o Claude Local Gateway agora"; WorkingDir: "{app}"; Flags: postinstall nowait skipifsilent shellexec

[Code]
var
  ModelsDirPage: TInputDirWizardPage;

procedure InitializeWizard;
begin
  ModelsDirPage := CreateInputDirPage(
    wpSelectDir,
    'Pasta dos Modelos de IA (.gguf)',
    'Onde estao ou ficarao salvos os seus modelos locais?',
    'Selecione a pasta onde o Claude Local Gateway deve buscar os arquivos .gguf (ex.: E:\IA MODELOS).',
    False,
    ''
  );
  ModelsDirPage.Add('');
  if DirExists('E:\IA MODELOS') then
    ModelsDirPage.Values[0] := 'E:\IA MODELOS'
  else
    ModelsDirPage.Values[0] := ExpandConstant('{userdocs}\IA MODELOS');
end;

function GetModelsDir(Param: String): String;
begin
  Result := ModelsDirPage.Values[0];
end;
