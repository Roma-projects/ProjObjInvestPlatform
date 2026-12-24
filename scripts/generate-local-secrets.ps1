param(
    [switch]$Rotate
)

$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSVersion.Major -lt 7) {
    throw 'PowerShell 7 or newer is required to generate the RSA signing key.'
}

$envPath = Join-Path (Split-Path -Parent $PSScriptRoot) '.env'
$examplePath = Join-Path (Split-Path -Parent $PSScriptRoot) '.env.example'
if (-not (Test-Path -LiteralPath $envPath)) {
    Copy-Item -LiteralPath $examplePath -Destination $envPath
}

$lines = [System.Collections.Generic.List[string]]::new()
$lines.AddRange([string[]](Get-Content -LiteralPath $envPath))
$secretNames = @(
    'POSTGRES_PASSWORD', 'RABBITMQ_DEFAULT_PASS', 'AUTH_DB_PASSWORD',
    'LISTING_DB_PASSWORD', 'MODERATION_DB_PASSWORD', 'ANALYTIC_AI_DB_PASSWORD',
    'MESSAGING_DB_PASSWORD', 'TINODE_DB_PASSWORD', 'TINODE_AUTH_BRIDGE_SECRET',
    'AUTH_GATEWAY_SECRET', 'LISTING_GATEWAY_SECRET', 'SEARCH_GATEWAY_SECRET',
    'MODERATION_GATEWAY_SECRET', 'ANALYTICS_GATEWAY_SECRET', 'ALERTMANAGER_WEBHOOK_TOKEN',
    'MESSAGING_GATEWAY_SECRET', 'NOTIFICATION_GATEWAY_SECRET',
    'AUTH_MODERATION_SECRET', 'LISTING_MODERATION_SECRET', 'MONGO_ROOT_PASSWORD',
    'AUTH_NOTIFICATION_SECRET',
    'CLICKHOUSE_ADMIN_PASSWORD', 'CLICKHOUSE_WRITER_PASSWORD', 'CLICKHOUSE_READER_PASSWORD',
    
    'SEARCH_MONGO_PASSWORD', 'ANALYTIC_SCRIPTS_MONGO_PASSWORD', 'PARSERS_MONGO_PASSWORD',
    'MESSAGING_MONGO_PASSWORD', 'NOTIFICATION_MONGO_PASSWORD', 'GATEWAY_REDIS_PASSWORD',
    'AUTH_REDIS_PASSWORD', 'SEARCH_REDIS_PASSWORD', 'ANALYTIC_AI_REDIS_PASSWORD'
)
$rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
try {
    foreach ($name in $secretNames) {
        $pattern = '^' + [regex]::Escape($name) + '='
        $foundIndexes = @()
        for ($i = 0; $i -lt $lines.Count; $i++) {
            if ($lines[$i] -match $pattern) { $foundIndexes += $i }
        }
        if ($foundIndexes.Count -gt 1) {
            throw "Duplicate $name entries in $envPath; remove duplicates before generating secrets."
        }
        $index = if ($foundIndexes.Count -eq 1) { $foundIndexes[0] } else { -1 }
        if (-not $Rotate -and $index -ge 0 -and $lines[$index] -notmatch '=(replace-with|change-this-password)(-|$)') { continue }

        $bytes = [byte[]]::new(36)
        $rng.GetBytes($bytes)
        $value = [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
        if ($index -ge 0) { $lines[$index] = "$name=$value" } else { $lines.Add("$name=$value") }
    }
} finally {
    $rng.Dispose()
}

# Tinode API signing key material and a matching non-root client key.
$tinodeKeyNames = @('TINODE_API_KEY_SALT', 'TINODE_UID_ENCRYPTION_KEY', 'TINODE_AUTH_TOKEN_KEY')
foreach ($name in $tinodeKeyNames) {
    $matchIndexes = @()
    for ($i = 0; $i -lt $lines.Count; $i++) {
        if ($lines[$i] -match ('^' + [regex]::Escape($name) + '=')) { $matchIndexes += $i }
    }
    if ($matchIndexes.Count -gt 1) { throw "Duplicate $name entries in $envPath." }
    $index = if ($matchIndexes.Count -eq 1) { $matchIndexes[0] } else { -1 }
    $mustGenerate = $Rotate -or $index -lt 0 -or $lines[$index] -match '=replace-with'
    if ($mustGenerate) {
        $byteCount = if ($name -eq 'TINODE_UID_ENCRYPTION_KEY') { 16 } else { 32 }
        $material = [byte[]]::new($byteCount)
        $generator = [System.Security.Cryptography.RandomNumberGenerator]::Create()
        try { $generator.GetBytes($material) } finally { $generator.Dispose() }
        $value = [Convert]::ToBase64String($material)
        if ($index -ge 0) { $lines[$index] = "$name=$value" } else { $lines.Add("$name=$value") }
    }
}

$saltIndex = -1
$clientKeyIndex = -1
for ($i = 0; $i -lt $lines.Count; $i++) {
    if ($lines[$i] -match '^TINODE_API_KEY_SALT=') { $saltIndex = $i }
    if ($lines[$i] -match '^TINODE_API_KEY=') { $clientKeyIndex = $i }
}
if ($saltIndex -ge 0 -and ($Rotate -or $clientKeyIndex -lt 0 -or $lines[$clientKeyIndex] -match '=replace-with')) {
    $saltText = ($lines[$saltIndex] -split '=', 2)[1]
    $salt = [Convert]::FromBase64String($saltText)
    $prefix = [byte[]]@(1, 0, 0, 0, 0, 1, 0, 0)
    $hmac = [System.Security.Cryptography.HMACMD5]::new($salt)
    try { $signature = $hmac.ComputeHash($prefix) } finally { $hmac.Dispose() }
    $clientBytes = [byte[]]::new(24)
    [Array]::Copy($prefix, 0, $clientBytes, 0, $prefix.Length)
    [Array]::Copy($signature, 0, $clientBytes, $prefix.Length, $signature.Length)
    $apiKey = [Convert]::ToBase64String($clientBytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
    if ($clientKeyIndex -ge 0) { $lines[$clientKeyIndex] = "TINODE_API_KEY=$apiKey" } else { $lines.Add("TINODE_API_KEY=$apiKey") }
}

$privateKeyLine = -1
$publicKeyLine = -1
for ($i = 0; $i -lt $lines.Count; $i++) {
    if ($lines[$i] -match '^JWT_PRIVATE_KEY_B64=') { $privateKeyLine = $i }
    if ($lines[$i] -match '^JWT_PUBLIC_KEY_B64=') { $publicKeyLine = $i }
}
$privateKeyNeedsGeneration = $Rotate -or $privateKeyLine -lt 0 -or $lines[$privateKeyLine] -match '=replace-with'
$publicKeyNeedsGeneration = $Rotate -or $publicKeyLine -lt 0 -or $lines[$publicKeyLine] -match '=replace-with'
if (-not $Rotate -and $privateKeyNeedsGeneration -ne $publicKeyNeedsGeneration) {
    throw 'JWT RSA key pair is incomplete. Supply both keys or use -Rotate to generate a new matching pair.'
}
if ($privateKeyNeedsGeneration -or $publicKeyNeedsGeneration) {
    $rsa = [System.Security.Cryptography.RSA]::Create(3072)
    try {
        $privateDer = [Convert]::ToBase64String($rsa.ExportPkcs8PrivateKey())
        $publicDer = [Convert]::ToBase64String($rsa.ExportSubjectPublicKeyInfo())
        $privateBody = ($privateDer -split '(.{64})' | Where-Object { $_ }) -join "`n"
        $publicBody = ($publicDer -split '(.{64})' | Where-Object { $_ }) -join "`n"
        $privatePem = "-----BEGIN PRIVATE KEY-----`n${privateBody}`n-----END PRIVATE KEY-----`n"
        $publicPem = "-----BEGIN PUBLIC KEY-----`n${publicBody}`n-----END PUBLIC KEY-----`n"
        $privateKey = [Convert]::ToBase64String([Text.Encoding]::ASCII.GetBytes($privatePem))
        $publicKey = [Convert]::ToBase64String([Text.Encoding]::ASCII.GetBytes($publicPem))
    } finally {
        $rsa.Dispose()
    }
    if ($privateKeyLine -ge 0) { $lines[$privateKeyLine] = "JWT_PRIVATE_KEY_B64=$privateKey" } else { $lines.Add("JWT_PRIVATE_KEY_B64=$privateKey") }
    if ($publicKeyLine -ge 0) { $lines[$publicKeyLine] = "JWT_PUBLIC_KEY_B64=$publicKey" } else { $lines.Add("JWT_PUBLIC_KEY_B64=$publicKey") }
}

# Remove the retired HS256 signing secret so it cannot be mistaken for an active setting.
$lines = [System.Collections.Generic.List[string]]::new([string[]]@($lines | Where-Object { $_ -notmatch '^JWT_SECRET_KEY=' }))

if (-not ($lines | Where-Object { $_ -match '^MONGO_ROOT_USERNAME=' })) {
    $lines.Add('MONGO_ROOT_USERNAME=miero_admin')
}
$userLine = $lines | Where-Object { $_ -match '^RABBITMQ_DEFAULT_USER=' } | Select-Object -First 1
$passLine = $lines | Where-Object { $_ -match '^RABBITMQ_DEFAULT_PASS=' } | Select-Object -First 1
$rabbitUrlIndex = -1
for ($i = 0; $i -lt $lines.Count; $i++) {
    if ($lines[$i] -match '^RABBITMQ_URL_DOCKER=') { $rabbitUrlIndex = $i; break }
}
if ($userLine -and $passLine -and ($Rotate -or $rabbitUrlIndex -lt 0 -or $lines[$rabbitUrlIndex] -match 'replace-with')) {
    $rabbitUser = ($userLine -split '=', 2)[1]
    $rabbitPassword = ($passLine -split '=', 2)[1]
    $scheme = 'amqp://'
    $authority = 'rabbitmq:5672'
    $virtualHost = '/'
    if ($rabbitUrlIndex -ge 0 -and $lines[$rabbitUrlIndex] -match '^RABBITMQ_URL_DOCKER=(amqps?://)(?:[^/@]+@)?([^/]+)(/.*)?$') {
        $scheme = $Matches[1]
        $authority = $Matches[2]
        if ($Matches[3]) { $virtualHost = $Matches[3] }
    }
    $escapedUser = [uri]::EscapeDataString($rabbitUser)
    $escapedPassword = [uri]::EscapeDataString($rabbitPassword)
    $rabbitUrl = "RABBITMQ_URL_DOCKER=${scheme}${escapedUser}:${escapedPassword}@${authority}${virtualHost}"
    if ($rabbitUrlIndex -ge 0) { $lines[$rabbitUrlIndex] = $rabbitUrl } else { $lines.Add($rabbitUrl) }
}

$encoding = [System.Text.UTF8Encoding]::new($false)
[System.IO.File]::WriteAllLines($envPath, $lines, $encoding)

# ---------------------------------------------------------------------------
# Propagate derived values from the root .env into each service's .env.
# RABBITMQ_URL and GATEWAY_SHARED_SECRET are shared between the root .env and the
# per-service .env files; keeping a single source of truth (the root .env) avoids
# stale placeholders like "change-this-password" and "replace-with-...".
# ---------------------------------------------------------------------------
function Get-EnvValue {
    param([string[]]$Lines, [string]$Name)
    $line = $Lines | Where-Object { $_ -match ('^' + [regex]::Escape($Name) + '\s*=') } | Select-Object -First 1
    if (-not $line) { return $null }
    return ($line -split '=', 2)[1]
}

function Set-EnvLine {
    # Replaces or appends a KEY=value line in a service .env, preserving comments and layout.
    param([string[]]$FileLines, [string]$Name, [string]$Value)
    $pattern = '^' + [regex]::Escape($Name) + '\s*='
    $found = $false
    $result = [System.Collections.Generic.List[string]]::new()
    foreach ($line in $FileLines) {
        if ($line -match $pattern) {
            if (-not $found) { $result.Add("$Name=$Value"); $found = $true }
            # drop any duplicate occurrences
        } else {
            $result.Add($line)
        }
    }
    if (-not $found) { $result.Add("$Name=$Value") }
    return ,$result.ToArray()
}

$rabbitmqUrlDocker = Get-EnvValue -Lines $lines -Name 'RABBITMQ_URL_DOCKER'
# Service files use the plain RABBITMQ_URL name for the same broker address.
$serviceRabbitmqUrl = $rabbitmqUrlDocker
if (-not $serviceRabbitmqUrl) {
    $rmqUser = Get-EnvValue -Lines $lines -Name 'RABBITMQ_DEFAULT_USER'
    $rmqPass = Get-EnvValue -Lines $lines -Name 'RABBITMQ_DEFAULT_PASS'
    if ($rmqUser -and $rmqPass) {
        $serviceRabbitmqUrl = "amqp://$([uri]::EscapeDataString($rmqUser)):$([uri]::EscapeDataString($rmqPass))@rabbitmq:5672/"
    }
}

# Every service .env that carries a RABBITMQ_URL gets the shared broker address.
$rabbitmqServices = @(
    'auth-service/.env', 'listing-service/.env', 'search-service/.env',
    'messaging-service/.env', 'moderation-service/.env', 'notification-service/.env',
    'parsers/.env', 'analytic-scripts/.env', 'analytic-ai/.env'
)

# Service .env path -> hashtable of KEY -> root .env variable name to copy from.
$serviceEnvRoot = @{
    'auth-service/.env'          = @{ 'GATEWAY_SHARED_SECRET' = 'AUTH_GATEWAY_SECRET'; 'MODERATION_SERVICE_SHARED_SECRET' = 'AUTH_MODERATION_SECRET' }
    'listing-service/.env'       = @{ 'GATEWAY_SHARED_SECRET' = 'LISTING_GATEWAY_SECRET'; 'MODERATION_SERVICE_SHARED_SECRET' = 'LISTING_MODERATION_SECRET' }
    'search-service/.env'        = @{ 'GATEWAY_SHARED_SECRET' = 'SEARCH_GATEWAY_SECRET' }
    'messaging-service/.env'     = @{ 'GATEWAY_SHARED_SECRET' = 'MESSAGING_GATEWAY_SECRET' }
    'moderation-service/.env'    = @{ 'GATEWAY_SHARED_SECRET' = 'MODERATION_GATEWAY_SECRET'; 'AUTH_MODERATION_SECRET' = 'AUTH_MODERATION_SECRET'; 'LISTING_MODERATION_SECRET' = 'LISTING_MODERATION_SECRET' }
    'notification-service/.env'  = @{ 'GATEWAY_SHARED_SECRET' = 'NOTIFICATION_GATEWAY_SECRET'; 'NOTIFICATION_SERVICE_SHARED_SECRET' = 'AUTH_NOTIFICATION_SECRET' }
}

foreach ($serviceEnv in ($rabbitmqServices + $serviceEnvRoot.Keys | Sort-Object -Unique)) {
    $servicePath = Join-Path (Split-Path -Parent $envPath) $serviceEnv
    if (-not (Test-Path -LiteralPath $servicePath)) { continue }
    $serviceLines = [System.Collections.Generic.List[string]]::new()
    $serviceLines.AddRange([string[]](Get-Content -LiteralPath $servicePath))
    $arr = $serviceLines.ToArray()

    if ($rabbitmqServices -contains $serviceEnv -and $serviceRabbitmqUrl) {
        $arr = (Set-EnvLine -FileLines $arr -Name 'RABBITMQ_URL' -Value $serviceRabbitmqUrl)
    }

    if ($serviceEnvRoot.ContainsKey($serviceEnv)) {
        foreach ($key in $serviceEnvRoot[$serviceEnv].Keys) {
            $rootVar = $serviceEnvRoot[$serviceEnv][$key]
            $value = Get-EnvValue -Lines $lines -Name $rootVar
            if ($value) {
                $arr = (Set-EnvLine -FileLines $arr -Name $key -Value $value)
            }
        }
    }

    [System.IO.File]::WriteAllLines($servicePath, $arr, $encoding)
}

if ($IsWindows) {
    $currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    & icacls.exe $envPath /inheritance:r /grant:r "${currentUser}:(F)" | Out-Null
    if ($LASTEXITCODE -ne 0) {
        throw "Could not restrict .env permissions for $currentUser."
    }
}
if ($Rotate) {
    Write-Warning 'Secrets were rotated in .env. Update existing datastore credentials in a coordinated maintenance window before restarting services.'
    Write-Output 'Rotated generated application secrets in .env.'
} else {
    Write-Output 'Generated missing local application secrets in .env; existing non-placeholder values were preserved.'
}
