param(
  [int]$Port = 8765,
  [switch]$Rebuild
)

$NodeExe = "C:\Users\Marvin Brenner\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe"
$ServerScript = Join-Path $PSScriptRoot "server.mjs"

$Args = @($ServerScript, "--port", $Port)
if ($Rebuild) {
  $Args += "--rebuild"
}

& $NodeExe @Args
