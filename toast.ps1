$ErrorActionPreference = 'Stop'

# Input is a UTF-8 JSON object on stdin: { "title": "...", "body": "..." }.
# Keep this script ASCII and never interpolate user/model text into PowerShell
# code. Text only enters through XML text nodes after XML escaping.
$utf8 = New-Object System.Text.UTF8Encoding($false)
$reader = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), $utf8, $false)
try {
    $raw = $reader.ReadToEnd()
} finally {
    $reader.Dispose()
}
$payload = $raw | ConvertFrom-Json
$title = [string]$payload.title
$body = [string]$payload.body
if ([string]::IsNullOrWhiteSpace($title) -or [string]::IsNullOrWhiteSpace($body)) {
    throw 'Toast payload must contain a title and a body.'
}
# JavaScript limits are in Unicode code points, while .Length counts UTF-16
# code units. 128/480 allow every 64/240-code-point payload, including emoji.
if ($title.Length -gt 128 -or $body.Length -gt 480) {
    throw 'Toast payload exceeds the local length limits.'
}

[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
[Windows.UI.Notifications.ToastNotification, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null

# Registered Windows PowerShell AppUserModelID: no shortcut, registry install,
# third-party PowerShell module, or network access is needed.
$appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe'
$escapedTitle = [System.Security.SecurityElement]::Escape($title)
$escapedBody = [System.Security.SecurityElement]::Escape($body)
$xml = New-Object Windows.Data.Xml.Dom.XmlDocument
$xml.LoadXml("<toast><visual><binding template=`"ToastText02`"><text id=`"1`">$escapedTitle</text><text id=`"2`">$escapedBody</text></binding></visual></toast>")

$notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId)
$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
$notifier.Show($toast)

# Give the Windows notification platform time to enqueue the toast before this
# short-lived helper exits. The DSH event callback never waits for this script.
Start-Sleep -Milliseconds 400
