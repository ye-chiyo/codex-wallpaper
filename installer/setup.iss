[Setup]
AppId=ye-chiyo.CodexWallpaper
AppName=Codex Wallpaper
AppVersion=1.1.0
DefaultDirName={localappdata}\Programs\Codex Wallpaper
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
WizardStyle=modern
OutputBaseFilename=CodexWallpaper-1.1.0-x64
UninstallDisplayIcon={app}\launcher\CodexWallpaper.exe
Compression=lzma2/fast
CloseApplications=no
AppMutex=Local\CodexWallpaper.P0b
SetupMutex=Local\CodexWallpaper.Setup
AllowNoIcons=yes
ChangesAssociations=no

[Languages]
Name: english; MessagesFile: "compiler:Default.isl"
Name: chinese; MessagesFile: "{#Chinese}"
Name: japanese; MessagesFile: "compiler:Languages\Japanese.isl"

[CustomMessages]
english.Menu=Create a Start menu shortcut
chinese.Menu=创建开始菜单快捷方式
japanese.Menu=スタートメニューに追加
english.Busy=Save your work and exit Codex Wallpaper completely, then retry. If the host cannot be verified, restart Windows.
chinese.Busy=请保存工作，完全退出壁纸版 Codex 后重试。若仍无法确认宿主状态，请重启 Windows。
japanese.Busy=作業を保存し、壁紙版 Codex を完全に終了してから再試行してください。確認できない場合は Windows を再起動してください。
english.Migrate=Replace the ZIP startup shortcut with this installation? The ZIP folder will be kept.
chinese.Migrate=将旧 ZIP 版登录启动项迁移到安装版？原目录会保留。
japanese.Migrate=ZIP 版の自動起動をインストール版に変更しますか？元のフォルダーは残ります。
english.Conflict=Another startup shortcut has the same name. Uncheck automatic startup or rename the old shortcut.
chinese.Conflict=登录启动项重名，请取消勾选登录启动或重命名原快捷方式。
japanese.Conflict=同名の自動起動項目があります。自動起動を解除するか、元の名前を変更してください。
english.Clear=Also delete local preview files and launch logs? To remove imported copies and settings, first cancel and use the two-step clear action in wallpaper settings (Alt+Shift+S). Original media and chats are kept.
chinese.Clear=还要清除本地预览缓存与启动记录吗？如需删除导入副本和设置，请先取消卸载，在壁纸设置（Alt+Shift+S）中两次确认“停用并清除本项目数据”。保留原素材与聊天。
japanese.Clear=プレビューと起動記録も削除しますか？設定と取り込んだコピーは、先にアンインストールを中止して壁紙設定（Alt+Shift+S）で削除を二度確認してください。元の素材とチャットは残ります。
english.Confirm=Delete the preview files and launch logs now? This cannot be undone.
chinese.Confirm=确认删除预览缓存与启动记录？此操作无法撤销。
japanese.Confirm=プレビューと起動記録を削除しますか？元に戻せません。

[Tasks]
Name: desktop; Description: "{cm:CreateDesktopIcon}"
Name: menu; Description: "{cm:Menu}"
Name: startup; Description: "{cm:AutoStartProgram,Codex Wallpaper}"; Flags: unchecked

[Files]
Source: "{#Payload}\launcher\node.exe"; Flags: dontcopy
Source: "{#Payload}\launcher\host-lock.mjs"; Flags: dontcopy
Source: "{#Payload}\launcher\maintenance.mjs"; Flags: dontcopy
Source: "{#Payload}\*"; DestDir: "{app}"; Excludes: "\package.json"; Flags: ignoreversion recursesubdirs
Source: "{#Payload}\package.json"; DestDir: "{app}"; Flags: ignoreversion; AfterInstall: VerifyPayload

[Icons]
Name: "{userdesktop}\Codex Wallpaper"; Filename: "{app}\launcher\CodexWallpaper.exe"; Tasks: desktop
Name: "{userprograms}\Codex Wallpaper"; Filename: "{app}\launcher\CodexWallpaper.exe"; Tasks: menu
Name: "{userstartup}\Codex Wallpaper"; Filename: "{app}\launcher\CodexWallpaper.exe"; Parameters: "--startup"; Tasks: startup; Flags: uninsneveruninstall

[Run]
Filename: "{app}\launcher\CodexWallpaper.exe"; Description: "{cm:LaunchProgram,Codex Wallpaper}"; Flags: postinstall nowait skipifsilent

[Code]
function Maintenance(Folder, Action: String): Boolean;
var
  Code: Integer;
begin
  Result := Exec(Folder + '\node.exe', '--no-use-env-proxy "' + Folder + '\maintenance.mjs" ' + Action,
                 Folder, SW_HIDE, ewWaitUntilTerminated, Code) and (Code = 0);
end;

function StartupPath: String;
begin
  Result := ExpandConstant('{userstartup}\Codex Wallpaper.lnk');
end;

function StartupOwner: String;
var
  Link, Shell: Variant;
  Script: String;
begin
  Result := 'missing';
  if not FileExists(StartupPath) then exit;
  Result := 'other';
  Shell := CreateOleObject('WScript.Shell');
  Link := Shell.CreateShortcut(StartupPath);
  if (CompareText(Link.TargetPath, ExpandConstant('{app}\launcher\CodexWallpaper.exe')) = 0)
     and (Link.Arguments = '--startup') then Result := 'installed';
  Script := Link.WorkingDirectory + '\Start-CodexWallpaper.ps1';
  if (Link.Description = 'Start the dedicated Codex wallpaper entry at Windows login.')
    and (CompareText(Link.TargetPath, ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe')) = 0)
    and (Link.Arguments = '-NoProfile -NonInteractive -STA -WindowStyle Hidden -File "' + Script + '" -Launch -Unattended')
    and FileExists(Script) then Result := 'zip';
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Owner: String;
begin
  Result := CustomMessage('Busy');
  ExtractTemporaryFile('node.exe');
  ExtractTemporaryFile('host-lock.mjs');
  ExtractTemporaryFile('maintenance.mjs');
  if not Maintenance(ExpandConstant('{tmp}'), 'idle') then exit;
  Result := CustomMessage('Conflict');
  Owner := StartupOwner;
  if WizardIsTaskSelected('startup') then begin
    if Owner = 'other' then exit;
    if (Owner = 'zip') and (SuppressibleMsgBox(CustomMessage('Migrate'), mbConfirmation, MB_YESNO or MB_DEFBUTTON2, IDNO) <> IDYES) then exit;
  end;
  Result := '';
end;

procedure VerifyPayload;
begin
  if not Maintenance(ExpandConstant('{app}\launcher'), 'verify') then
    RaiseException(CustomMessage('Busy'));
end;

procedure CurStepChanged(Step: TSetupStep);
begin
  if Step = ssPostInstall then begin
    if not WizardIsTaskSelected('startup') and (StartupOwner = 'installed') then DeleteFile(StartupPath);
  end;
end;

function InitializeUninstall(): Boolean;
begin
  Result := Maintenance(ExpandConstant('{app}\launcher'), 'idle');
  if not Result then SuppressibleMsgBox(CustomMessage('Busy'), mbError, MB_OK, IDOK);
end;

procedure CurUninstallStepChanged(Step: TUninstallStep);
var
  Answer: Integer;
begin
  if Step <> usUninstall then exit;
  Answer := SuppressibleMsgBox(CustomMessage('Clear'), mbConfirmation, MB_YESNOCANCEL or MB_DEFBUTTON2, IDNO);
  if Answer = IDCANCEL then Abort;
  if (Answer = IDYES) and (MsgBox(CustomMessage('Confirm'), mbConfirmation, MB_YESNO or MB_DEFBUTTON2) = IDYES) then
    if not Maintenance(ExpandConstant('{app}\launcher'), 'clear-cache') then RaiseException(CustomMessage('Busy'));
  if StartupOwner = 'installed' then DeleteFile(StartupPath);
end;
