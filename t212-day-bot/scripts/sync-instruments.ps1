param(
  [string]$Ticker
)

$ErrorActionPreference = "Stop"
$projectRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot ".."))
Set-Location $projectRoot

npm run build --workspace @t212/core
if ($LASTEXITCODE -ne 0) {
  exit $LASTEXITCODE
}

npm run build --workspace @t212/t212
if ($LASTEXITCODE -ne 0) {
  exit $LASTEXITCODE
}

$keyWasAlreadySet = -not [string]::IsNullOrWhiteSpace(
  $env:SUPABASE_SERVICE_ROLE_KEY
)
$secureKey = $null
$keyPointer = [IntPtr]::Zero
$exitCode = 1

try {
  if (-not $keyWasAlreadySet) {
    $secureKey = Read-Host "Supabase service-role key" -AsSecureString
    $keyPointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureKey)
    $env:SUPABASE_SERVICE_ROLE_KEY =
      [Runtime.InteropServices.Marshal]::PtrToStringBSTR($keyPointer)
  }

  if ([string]::IsNullOrWhiteSpace($Ticker)) {
    node .\scripts\sync-instruments.mjs
  }
  else {
    node .\scripts\sync-instruments.mjs $Ticker
  }
  $exitCode = $LASTEXITCODE
}
finally {
  if (-not $keyWasAlreadySet) {
    Remove-Item Env:\SUPABASE_SERVICE_ROLE_KEY -ErrorAction SilentlyContinue
  }
  if ($keyPointer -ne [IntPtr]::Zero) {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($keyPointer)
  }
  if ($null -ne $secureKey) {
    $secureKey.Dispose()
  }
}

exit $exitCode
