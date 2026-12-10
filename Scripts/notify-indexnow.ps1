#Requires -Version 7.4
[CmdletBinding(DefaultParameterSetName = "Submit")]
param(
  [Parameter(Mandatory, ParameterSetName = "Snapshot")]
  [switch]$Snapshot,

  [Parameter(ParameterSetName = "Snapshot")]
  [Parameter(Mandatory, ParameterSetName = "Submit")]
  [string]$DistPath,

  [Parameter(ParameterSetName = "Submit")]
  [string]$PreviousContent
)

$ErrorActionPreference = "Stop"
$siteUrl = "https://tankwars-game.com/"
$publicBaseUrl = $siteUrl
$indexNowApiUrl = "https://api.indexnow.org/indexnow"
$maxPublicHtmlBytes = 262144
$maxSitemapBytes = 262144
$requestTimeout = [TimeSpan]::FromSeconds(5)
$regexTimeout = [TimeSpan]::FromSeconds(1)
$nbIgnoreCaseSingle = [System.Text.RegularExpressions.RegexOptions]::IgnoreCase -bor
                      [System.Text.RegularExpressions.RegexOptions]::Singleline -bor
                      [System.Text.RegularExpressions.RegexOptions]::NonBacktracking
$nbIgnoreCase = [System.Text.RegularExpressions.RegexOptions]::IgnoreCase -bor
                [System.Text.RegularExpressions.RegexOptions]::NonBacktracking

$linkTagRegex = [regex]::new(
  '<!--.*?(?:-->|\z)|<script\b[^>]*>.*?(?:</script\s*>|\z)|<link\b(?<attributes>(?:\s(?:[^>"'']|"[^"]*"|''[^'']*'')*)?)>',
  $nbIgnoreCaseSingle,
  $regexTimeout
)
$commentOrScriptRegex = [regex]::new(
  '<!--.*?(?:-->|\z)|<script(?<attributes>\s(?:[^>"'']|"[^"]*"|''[^'']*'')*)?>(?<data>.*?)</script\s*>',
  $nbIgnoreCaseSingle,
  $regexTimeout
)
$attrRegex = [regex]::new(
  '(?<name>[a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"(?<dq>[^"]*)"|''(?<sq>[^'']*)''|(?<uq>[^\s"''=<>`]+)))?',
  $nbIgnoreCase,
  $regexTimeout
)
$robotsDirectivePrefixRegex = [regex]::new(
  '\A\s*(?<prefix>[a-z0-9_.-]+)\s*:\s*(?<rule>.*)\z',
  $nbIgnoreCase,
  $regexTimeout
)
$scriptModuleTagRegex = [regex]::new(
  '<!--.*?(?:-->|\z)|<script(?<attributes>\s(?:[^>"'']|"[^"]*"|''[^'']*'')*)?>.*?(?:</script\s*>|\z)',
  $nbIgnoreCaseSingle,
  $regexTimeout
)
$builtModuleSrcRegex = [regex]::new(
  '\A/assets/[^"''\s<>]+\.js\z',
  $nbIgnoreCase,
  $regexTimeout
)
$metaTagRegex = [regex]::new(
  '<!--.*?(?:-->|\z)|<script\b[^>]*>.*?(?:</script\s*>|\z)|<meta\b(?<attributes>\s(?:[^>"'']|"[^"]*"|''[^'']*'')*)>',
  $nbIgnoreCaseSingle,
  $regexTimeout
)
$noIndexDirectiveRegex = [regex]::new('(?:\A|,)\s*(?:noindex|none)\s*(?:,|\z)', $nbIgnoreCase, $regexTimeout)
$jsonLdTypeRegex = [regex]::new(
  '\A(?:[^"'']|"[^"]*"|''[^'']*'')*?\s+type\s*=\s*(?:"application/ld\+json"|''application/ld\+json''|application/ld\+json(?:\s|\z))',
  $nbIgnoreCase,
  $regexTimeout
)
$jsonCompactRegex = [regex]::new(
  '("(?:\\.|[^"\\])*")|[\t\n\r ]+',
  [System.Text.RegularExpressions.RegexOptions]::NonBacktracking,
  $regexTimeout
)
$fieldsRegex = [regex]::new(
  '<title\b[^>]*>.*?</title\s*>|<header\b[^>]*>.*?</header\s*>|<main\b[^>]*>.*?</main\s*>|<footer\b[^>]*>.*?</footer\s*>|<meta\b[^>]*(?:\sname="(?:description|twitter:[^"]+)"|\sproperty="og:[^"]+")[^>]*>|<link\b[^>]*\srel="(?:canonical|alternate)"[^>]*>',
  $nbIgnoreCaseSingle,
  $regexTimeout
)

Add-Type -AssemblyName System.Net.Http
$httpHandler = $null
$httpClient = $null

function Get-IndexableContent {
  param([string]$Html)

  # Les scripts exécutables (module Vite, analytique) et commentaires HTML ne font pas partie du contenu.
  # Extraire les blocs JSON-LD actifs et retirer commentaires + <script> en une seule passe linéaire.
  $structuredData = [System.Collections.Generic.List[string]]::new()
  $cleaned = $commentOrScriptRegex.Replace($Html, {
    param($match)
    if ($match.Groups['data'].Success -and $jsonLdTypeRegex.IsMatch($match.Groups['attributes'].Value)) {
      # Normaliser la mise en forme JSON tout en conservant les espaces dans les chaînes.
      $json = $jsonCompactRegex.Replace($match.Groups['data'].Value, '$1')
      $structuredData.Add('<script type="application/ld+json">' + $json + '</script>')
    }
    return ''
  })

  $fields = $fieldsRegex.Matches($cleaned)
  $htmlContent = (($fields.Value -join ' ') -replace '\s+', ' ').Trim()
  return (($htmlContent, ($structuredData -join ' ')) -join ' ').Trim()
}

function Get-BuiltModuleSrc {
  param([string]$Html)

  foreach ($tag in $scriptModuleTagRegex.Matches($Html)) {
    if (-not $tag.Groups['attributes'].Success) {
      continue
    }
    $attributes = @{}
    foreach ($attr in $attrRegex.Matches($tag.Groups['attributes'].Value)) {
      $name = $attr.Groups['name'].Value
      if (-not $attributes.ContainsKey($name)) {
        $attributes[$name] = [System.Net.WebUtility]::HtmlDecode(
          $attr.Groups['dq'].Value + $attr.Groups['sq'].Value + $attr.Groups['uq'].Value
        )
      }
    }
    if ($attributes.ContainsKey('type') -and
        $attributes['type'].Trim().Equals('module', [System.StringComparison]::OrdinalIgnoreCase) -and
        $attributes.ContainsKey('src') -and
        $builtModuleSrcRegex.IsMatch($attributes['src'])) {
      return $attributes['src']
    }
  }
  return $null
}

function Test-HtmlCanonical {
  param(
    [string]$Html,
    [string]$ExpectedCanonical
  )

  $foundMatch = $false
  foreach ($linkMatch in $linkTagRegex.Matches($Html)) {
    if (-not $linkMatch.Groups['attributes'].Success) {
      continue
    }
    $relValue = $null
    $hrefValue = $null
    foreach ($attr in $attrRegex.Matches($linkMatch.Groups['attributes'].Value)) {
      $attrName = $attr.Groups['name'].Value.ToLowerInvariant()
      $rawVal = if ($attr.Groups['dq'].Success) {
        $attr.Groups['dq'].Value
      } elseif ($attr.Groups['sq'].Success) {
        $attr.Groups['sq'].Value
      } else {
        $attr.Groups['uq'].Value
      }
      $attrVal = [System.Net.WebUtility]::HtmlDecode($rawVal)
      if ($attrName -eq 'rel' -and $null -eq $relValue) { $relValue = $attrVal }
      elseif ($attrName -eq 'href' -and $null -eq $hrefValue) { $hrefValue = $attrVal }
    }
    if ($null -ne $relValue) {
      $relTokens = @($relValue.ToLowerInvariant() -split '\s+' | Where-Object { $_ })
      if ($relTokens -contains 'canonical') {
        if ($foundMatch -or $hrefValue -cne $ExpectedCanonical) {
          return $false
        }
        $foundMatch = $true
      }
    }
  }
  return $foundMatch
}

function Test-HtmlNoIndex {
  param([string]$Html)

  foreach ($tag in $metaTagRegex.Matches($Html)) {
    $attributes = @{}
    foreach ($attr in $attrRegex.Matches($tag.Groups['attributes'].Value)) {
      $name = $attr.Groups['name'].Value
      if (-not $attributes.ContainsKey($name)) {
        $attributes[$name] = [System.Net.WebUtility]::HtmlDecode(
          $attr.Groups['dq'].Value + $attr.Groups['sq'].Value + $attr.Groups['uq'].Value
        )
      }
    }
    if ($attributes['name'] -in 'robots', 'bingbot' -and
        $noIndexDirectiveRegex.IsMatch([string]$attributes['content'])) {
      return $true
    }
  }
  return $false
}

function Test-RobotsHeaderNoIndex {
  param([System.Net.Http.Headers.HttpResponseHeaders]$Headers)

  $values = $null
  if ($Headers.TryGetValues('X-Robots-Tag', [ref]$values)) {
    foreach ($value in $values) {
      $appliesToBing = $true
      foreach ($directive in $value.Split(',')) {
        $prefixMatch = $robotsDirectivePrefixRegex.Match($directive)
        if ($prefixMatch.Success) {
          $prefix = $prefixMatch.Groups['prefix'].Value
          # Ces directives prennent une valeur après les deux-points et conservent la portée courante.
          if ($prefix -in 'max-snippet', 'max-image-preview', 'max-video-preview', 'unavailable_after') {
            continue
          }
          $appliesToBing = $prefix -eq 'bingbot'
          $directive = $prefixMatch.Groups['rule'].Value
        }
        if ($appliesToBing -and $noIndexDirectiveRegex.IsMatch($directive)) {
          return $true
        }
      }
    }
  }
  return $false
}

function Resolve-SitemapPath {
  param([string]$ExplicitDistPath)

  $candidates = [System.Collections.Generic.List[string]]::new()
  if (-not [string]::IsNullOrWhiteSpace($ExplicitDistPath)) {
    $candidates.Add((Join-Path $ExplicitDistPath "sitemap.xml"))
  } else {
    $candidates.Add((Join-Path $PSScriptRoot "../dist/sitemap.xml"))
    $candidates.Add((Join-Path $PSScriptRoot "../public/sitemap.xml"))
    $candidates.Add((Join-Path $PSScriptRoot "dist/sitemap.xml"))
  }

  foreach ($candidate in $candidates) {
    if (Test-Path -LiteralPath $candidate -PathType Leaf) {
      return $candidate
    }
  }
  throw "Le fichier sitemap.xml est introuvable."
}

function Get-SitemapEntries {
  param([string]$SitemapPath)

  $info = Get-Item -LiteralPath $SitemapPath
  if ($info.Length -le 0 -or $info.Length -gt $maxSitemapBytes) {
    throw "Le fichier sitemap.xml est vide ou anormalement volumineux."
  }

  $xmlSettings = [System.Xml.XmlReaderSettings]::new()
  $xmlSettings.DtdProcessing = [System.Xml.DtdProcessing]::Prohibit
  $xmlSettings.XmlResolver = $null

  $seen = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::Ordinal)
  $entries = [System.Collections.Generic.List[object]]::new()

  $reader = $null
  try {
    $reader = [System.Xml.XmlReader]::Create($SitemapPath, $xmlSettings)
    $inUrl = $false
    while ($reader.Read()) {
      if ($reader.NodeType -eq [System.Xml.XmlNodeType]::Element) {
        if ($reader.LocalName -eq 'url' -and $reader.NamespaceURI -eq 'http://www.sitemaps.org/schemas/sitemap/0.9') {
          $inUrl = $true
        } elseif ($inUrl -and $reader.LocalName -eq 'loc' -and $reader.NamespaceURI -eq 'http://www.sitemaps.org/schemas/sitemap/0.9') {
          $loc = $reader.ReadElementContentAsString().Trim()
          if (-not $loc.StartsWith($siteUrl, [System.StringComparison]::Ordinal) -or $loc.Contains('?') -or $loc.Contains('#')) {
            throw "URL du sitemap invalide : $loc"
          }
          $relative = $loc.Substring($siteUrl.Length)
          if ($relative.StartsWith('/') -or $relative.Contains('//') -or $relative.Contains('\') -or
              $relative -match '\s|%|(?:^|/)\.\.?(?:/|$)') {
            throw "URL du sitemap invalide (chemin non canonique) : $loc"
          }
          if ($relative -match '(?:^|/)contact(?:/|$)|(?:^|/)404\.html$') {
            throw "URL exclue trouvée dans sitemap.xml : $loc"
          }
          if ($relative -match '\.html?$') {
            throw "URL du sitemap invalide (fichier HTML explicite) : $loc"
          }
          if ($relative.Length -gt 0 -and -not $relative.EndsWith('/')) {
            throw "URL du sitemap invalide (barre oblique finale manquante) : $loc"
          }
          if (-not $seen.Add($loc)) {
            continue
          }
          $entries.Add([pscustomobject]@{
            CanonicalUrl = $loc
            PublicUrl = "${publicBaseUrl}${relative}"
            LocalRelativePath = "${relative}index.html"
            IsPlayable = ($relative -eq "" -or $relative -ceq "fr/")
          })
        }
      } elseif ($reader.NodeType -eq [System.Xml.XmlNodeType]::EndElement -and $reader.LocalName -eq 'url') {
        $inUrl = $false
      }
    }
  }
  finally {
    if ($null -ne $reader) { $reader.Dispose() }
  }

  if ($entries.Count -eq 0) {
    throw "Le fichier sitemap.xml ne contient aucune URL valide."
  }
  return @($entries.ToArray())
}

function Read-BoundedResponseText {
  param(
    [System.Net.Http.HttpResponseMessage]$Response,
    [int]$MaxBytes,
    [System.Threading.CancellationToken]$CancellationToken
  )

  $contentLength = $Response.Content.Headers.ContentLength
  if ($null -ne $contentLength -and ($contentLength -gt $MaxBytes -or $contentLength -eq 0)) {
    throw [System.IO.InvalidDataException]::new("La réponse de la page publique est vide ou anormalement volumineuse.")
  }

  $encoding = [System.Text.UTF8Encoding]::new($false)
  $charSet = $Response.Content.Headers.ContentType?.CharSet
  if (-not [string]::IsNullOrWhiteSpace($charSet)) {
    try {
      $encoding = [System.Text.Encoding]::GetEncoding($charSet.Trim('"', "'", ' '))
    }
    catch [System.ArgumentException] {
      $encoding = [System.Text.UTF8Encoding]::new($false)
    }
  }

  $stream = $null
  $bufferStream = $null
  try {
    $stream = $Response.Content.ReadAsStreamAsync($CancellationToken).GetAwaiter().GetResult()
    $bufferStream = [System.IO.MemoryStream]::new()
    $chunk = [byte[]]::new(8192)
    $totalBytes = 0
    while ($true) {
      $toRead = [Math]::Min($chunk.Length, ($MaxBytes + 1) - $totalBytes)
      $bytesRead = $stream.ReadAsync($chunk, 0, $toRead, $CancellationToken).GetAwaiter().GetResult()
      if ($bytesRead -le 0) { break }
      $totalBytes += $bytesRead
      if ($totalBytes -gt $MaxBytes) {
        throw [System.IO.InvalidDataException]::new("La réponse de la page publique est vide ou anormalement volumineuse.")
      }
      $bufferStream.Write($chunk, 0, $bytesRead)
    }
    if ($totalBytes -eq 0) {
      throw [System.IO.InvalidDataException]::new("La réponse de la page publique est vide ou anormalement volumineuse.")
    }
    return $encoding.GetString($bufferStream.GetBuffer(), 0, [int]$bufferStream.Length)
  }
  finally {
    if ($null -ne $bufferStream) { $bufferStream.Dispose() }
    if ($null -ne $stream) { $stream.Dispose() }
  }
}

function Invoke-PublicPageGet {
  param([string]$Url)

  $requestCancellation = [System.Threading.CancellationTokenSource]::new($requestTimeout)
  $request = $null
  $response = $null
  try {
    $request = [System.Net.Http.HttpRequestMessage]::new([System.Net.Http.HttpMethod]::Get, $Url)
    $request.Headers.TryAddWithoutValidation("Cache-Control", "no-cache") | Out-Null
    try {
      $response = $httpClient.SendAsync($request, [System.Net.Http.HttpCompletionOption]::ResponseHeadersRead, $requestCancellation.Token).GetAwaiter().GetResult()
    }
    catch {
      if ($requestCancellation.IsCancellationRequested -or $_.Exception -is [System.OperationCanceledException]) {
        return [pscustomobject]@{ Kind = "error"; StatusCode = 0; Error = "Délai dépassé lors de l’accès à $Url." }
      }
      return [pscustomobject]@{ Kind = "error"; StatusCode = 0; Error = "La page publique est inaccessible ($Url)." }
    }
    $statusCode = [int]$response.StatusCode
    if ($statusCode -eq 404) {
      return [pscustomobject]@{ Kind = "missing"; StatusCode = 404; Html = "" }
    }
    if ($statusCode -ne 200) {
      return [pscustomobject]@{ Kind = "error"; StatusCode = $statusCode; Error = "La page publique $Url a répondu HTTP $statusCode." }
    }
    try {
      $html = Read-BoundedResponseText -Response $response -MaxBytes $maxPublicHtmlBytes -CancellationToken $requestCancellation.Token
      if ((Test-RobotsHeaderNoIndex -Headers $response.Headers) -or (Test-HtmlNoIndex -Html $html)) {
        return [pscustomobject]@{ Kind = "noindex"; StatusCode = 200 }
      }
      return [pscustomobject]@{ Kind = "ok"; StatusCode = 200; Html = $html }
    }
    catch {
      if ($_.Exception -is [System.IO.InvalidDataException]) {
        return [pscustomobject]@{ Kind = "error"; StatusCode = 200; Error = $_.Exception.Message }
      }
      if ($requestCancellation.IsCancellationRequested -or $_.Exception -is [System.OperationCanceledException]) {
        return [pscustomobject]@{ Kind = "error"; StatusCode = 200; Error = "Délai dépassé lors de l’accès à $Url." }
      }
      return [pscustomobject]@{ Kind = "error"; StatusCode = 200; Error = "La page publique est inaccessible ($Url)." }
    }
  }
  finally {
    if ($null -ne $response) { $response.Dispose() }
    if ($null -ne $request) { $request.Dispose() }
    $requestCancellation.Dispose()
  }
}

function Parse-PreviousSnapshot {
  param([string]$RawSnapshot)

  if ([string]::IsNullOrEmpty($RawSnapshot)) {
    return $null
  }
  try {
    $parsed = ConvertFrom-Json -InputObject $RawSnapshot -AsHashtable -NoEnumerate -Depth 6
  }
  catch {
    $parsed = $null
  }
  if ($parsed -is [hashtable] -and $parsed['version'] -is [long] -and $parsed['version'] -eq 1 -and
      $parsed['pages'] -is [hashtable]) {
    $validPages = $true
    foreach ($page in $parsed['pages'].Values) {
      if ($page -isnot [hashtable] -or $page['status'] -cnotin 'present', 'missing', 'error' -or
          ($page['status'] -ceq 'present' -and $page['content'] -isnot [string]) -or
          ($page['status'] -ceq 'error' -and $page['error'] -isnot [string])) {
        $validPages = $false
        break
      }
    }
    if ($validPages) { return $parsed['pages'] }
  }
  Write-Warning "IndexNow : cliché précédent illisible ou de format inattendu. Toutes les pages indexables du build seront revérifiées."
  return $null
}

try {
  $httpHandler = [System.Net.Http.SocketsHttpHandler]::new()
  $httpHandler.AllowAutoRedirect = $false
  $httpHandler.MaxResponseDrainSize = 0
  $httpClient = [System.Net.Http.HttpClient]::new($httpHandler)
  $httpClient.Timeout = [System.Threading.Timeout]::InfiniteTimeSpan
  $httpClient.MaxResponseContentBufferSize = $maxPublicHtmlBytes

  if (-not [string]::IsNullOrWhiteSpace($DistPath)) {
    # Set-Location ne change pas le répertoire de travail des API .NET.
    $DistPath = $PSCmdlet.GetUnresolvedProviderPathFromPSPath($DistPath)
  }
  $sitemapPath = Resolve-SitemapPath -ExplicitDistPath $DistPath
  $sitemapEntries = Get-SitemapEntries -SitemapPath $sitemapPath

  if ($Snapshot) {
    $pages = [ordered]@{}
    $usableCount = 0
    $firstError = $null
    foreach ($entry in $sitemapEntries) {
      $result = Invoke-PublicPageGet -Url $entry.PublicUrl
      if ($result.Kind -in 'missing', 'noindex') {
        $usableCount++
        $pages[$entry.CanonicalUrl] = [ordered]@{ status = "missing" }
      } elseif ($result.Kind -eq "ok") {
        $usableCount++
        if (Test-HtmlCanonical -Html $result.Html -ExpectedCanonical $entry.CanonicalUrl) {
          $pages[$entry.CanonicalUrl] = [ordered]@{
            status = "present"
            content = Get-IndexableContent $result.Html
          }
        } else {
          $pages[$entry.CanonicalUrl] = [ordered]@{ status = "missing" }
        }
      } else {
        if ($null -eq $firstError) { $firstError = $result.Error }
        $pages[$entry.CanonicalUrl] = [ordered]@{
          status = "error"
          error = $result.Error
        }
      }
    }
    if ($usableCount -eq 0 -and $null -ne $firstError) {
      throw $firstError
    }
    return (ConvertTo-Json -InputObject ([ordered]@{ version = 1; pages = $pages }) -Depth 5 -Compress)
  }

  $previousPages = Parse-PreviousSnapshot -RawSnapshot $PreviousContent
  $candidates = [System.Collections.Generic.List[object]]::new()
  $fullDist = [System.IO.Path]::GetFullPath($DistPath).TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
  $pathComparison = if ([System.OperatingSystem]::IsWindows()) {
    [System.StringComparison]::OrdinalIgnoreCase
  } else {
    [System.StringComparison]::Ordinal
  }
  $indexableBuildCount = 0

  foreach ($entry in $sitemapEntries) {
    $localFilePath = [System.IO.Path]::GetFullPath((Join-Path $DistPath $entry.LocalRelativePath))
    if (-not $localFilePath.StartsWith($fullDist, $pathComparison)) {
      throw "Chemin résolu hors du dossier de build : $($entry.LocalRelativePath)"
    }
    if (-not (Test-Path -LiteralPath $localFilePath -PathType Leaf)) {
      throw "Le build Pages ne contient pas $($entry.LocalRelativePath)."
    }
    $localHtml = Get-Content -LiteralPath $localFilePath -Raw
    if ([string]::IsNullOrEmpty($localHtml)) {
      throw "Le fichier $($entry.LocalRelativePath) du build Pages est vide."
    }
    if (-not (Test-HtmlCanonical -Html $localHtml -ExpectedCanonical $entry.CanonicalUrl)) {
      throw "Le fichier $($entry.LocalRelativePath) ne contient pas l’URL canonique attendue ($($entry.CanonicalUrl))."
    }
    if (Test-HtmlNoIndex -Html $localHtml) {
      Write-Warning "IndexNow : page exclue de l’indexation dans le build ($($entry.CanonicalUrl))."
      continue
    }
    $indexableBuildCount++
    $builtModuleSrc = $null
    if ($entry.IsPlayable) {
      $builtModuleSrc = Get-BuiltModuleSrc -Html $localHtml
      if ([string]::IsNullOrEmpty($builtModuleSrc)) {
        throw "Le fichier $($entry.LocalRelativePath) ne contient pas le module Vite attendu."
      }
    }
    $builtContent = Get-IndexableContent $localHtml

    $isChangedOrNew = $true
    if ($null -ne $previousPages -and $previousPages.ContainsKey($entry.CanonicalUrl)) {
      $prevEntry = $previousPages[$entry.CanonicalUrl]
      if ($prevEntry -is [hashtable] -and $prevEntry['status'] -eq 'present' -and ($prevEntry['content'] -ceq $builtContent)) {
        $isChangedOrNew = $false
      } elseif ($prevEntry -is [hashtable] -and $prevEntry['status'] -eq 'error') {
        Write-Warning "IndexNow : lecture préalable en erreur pour $($entry.CanonicalUrl) ($($prevEntry['error'])); vérification forcée."
      }
    }

    if ($isChangedOrNew) {
      $candidates.Add([pscustomobject]@{
        CanonicalUrl = $entry.CanonicalUrl
        PublicUrl = $entry.PublicUrl
        IsPlayable = $entry.IsPlayable
        BuiltModuleSrc = $builtModuleSrc
        BuiltContent = $builtContent
      })
    }
  }

  if ($indexableBuildCount -eq 0) {
    throw "Aucune page du build n’est indexable (toutes exclues par noindex)."
  }

  if ($candidates.Count -eq 0) {
    Write-Host "IndexNow : contenu inchangé."
    return
  }

  $confirmedSet = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::Ordinal)
  $unconfirmedReasons = @{}

  for ($attempt = 1; $attempt -le 3; $attempt++) {
    $pendingCount = 0
    foreach ($candidate in $candidates) {
      if ($confirmedSet.Contains($candidate.CanonicalUrl)) {
        continue
      }
      $pendingCount++
      $result = Invoke-PublicPageGet -Url $candidate.PublicUrl
      if ($result.Kind -eq "ok") {
        $canonicalOk = Test-HtmlCanonical -Html $result.Html -ExpectedCanonical $candidate.CanonicalUrl
        $contentOk = (Get-IndexableContent $result.Html) -ceq $candidate.BuiltContent
        $moduleOk = $true
        if ($candidate.IsPlayable) {
          $liveModuleSrc = Get-BuiltModuleSrc -Html $result.Html
          $moduleOk = (-not [string]::IsNullOrEmpty($liveModuleSrc)) -and ($liveModuleSrc -ceq $candidate.BuiltModuleSrc)
        }
        if ($canonicalOk -and $contentOk -and $moduleOk) {
          [void]$confirmedSet.Add($candidate.CanonicalUrl)
          $unconfirmedReasons.Remove($candidate.CanonicalUrl)
        } else {
          $unconfirmedReasons[$candidate.CanonicalUrl] = "contenu ou ressource publique encore périmée"
        }
      } elseif ($result.Kind -eq "noindex") {
        $unconfirmedReasons[$candidate.CanonicalUrl] = "la page publique exclut l’indexation (noindex)"
      } elseif ($result.Kind -eq "missing") {
        $unconfirmedReasons[$candidate.CanonicalUrl] = "HTTP 404"
      } else {
        $unconfirmedReasons[$candidate.CanonicalUrl] = $result.Error
      }
    }
    if ($confirmedSet.Count -eq $candidates.Count) {
      break
    }
    if ($attempt -lt 3 -and $pendingCount -gt 0) {
      Start-Sleep -Seconds 2
    }
  }

  $confirmedUrls = [System.Collections.Generic.List[string]]::new()
  foreach ($candidate in $candidates) {
    if ($confirmedSet.Contains($candidate.CanonicalUrl)) {
      $confirmedUrls.Add($candidate.CanonicalUrl)
    } else {
      $reason = $unconfirmedReasons[$candidate.CanonicalUrl]
      Write-Warning "IndexNow : page non confirmée sur le domaine public ($($candidate.CanonicalUrl)) : $reason"
    }
  }

  if ($confirmedUrls.Count -eq 0) {
    $distinctReasons = @($unconfirmedReasons.Values | Select-Object -Unique)
    if ($distinctReasons.Count -eq 1 -and $distinctReasons[0] -ne "contenu ou ressource publique encore périmée") {
      throw $distinctReasons[0]
    }
    throw "Aucune page candidate du nouveau build n’est encore confirmée sur le domaine public."
  }

  $keyFiles = @(Get-ChildItem -LiteralPath $DistPath -File -Filter "*.txt" |
    Where-Object { $_.BaseName -cmatch '\A[a-f0-9]{64}\z' })
  if ($keyFiles.Count -ne 1) {
    throw "Le build doit contenir un seul fichier de clé IndexNow."
  }
  $key = $keyFiles[0].BaseName
  $keyContent = Get-Content -LiteralPath $keyFiles[0].FullName -Raw
  if ([string]::IsNullOrEmpty($keyContent) -or $keyContent.Trim() -cne $key) {
    throw "Le contenu du fichier de clé IndexNow ne correspond pas à son nom."
  }

  $siteHost = ([uri]$siteUrl).Host
  $payloadObject = [ordered]@{
    host = $siteHost
    key = $key
    keyLocation = "${siteUrl}${key}.txt"
    urlList = @($confirmedUrls.ToArray())
  }
  $payloadJson = ConvertTo-Json -InputObject $payloadObject -Depth 3 -Compress

  $indexNowCancellation = [System.Threading.CancellationTokenSource]::new($requestTimeout)
  $indexNowRequest = $null
  $submission = $null
  try {
    $indexNowRequest = [System.Net.Http.HttpRequestMessage]::new([System.Net.Http.HttpMethod]::Post, $indexNowApiUrl)
    $indexNowRequest.Content = [System.Net.Http.StringContent]::new($payloadJson, [System.Text.UTF8Encoding]::new($false), "application/json")
    try {
      $submission = $httpClient.SendAsync($indexNowRequest, [System.Net.Http.HttpCompletionOption]::ResponseHeadersRead, $indexNowCancellation.Token).GetAwaiter().GetResult()
    }
    catch {
      if ($indexNowCancellation.IsCancellationRequested -or $_.Exception -is [System.OperationCanceledException]) {
        throw "Délai dépassé lors de l’envoi à IndexNow."
      }
      throw "Impossible de joindre IndexNow."
    }
    $urlSummary = $confirmedUrls -join ", "
    switch ([int]$submission.StatusCode) {
      200 { Write-Host "IndexNow : $($confirmedUrls.Count) URL(s) soumise(s) ($urlSummary)." }
      202 { Write-Host "IndexNow : $($confirmedUrls.Count) URL(s) reçue(s), validation de la clé en attente ($urlSummary)." }
      default { throw "IndexNow a répondu HTTP $([int]$submission.StatusCode)." }
    }
  }
  finally {
    if ($null -ne $submission) { $submission.Dispose() }
    if ($null -ne $indexNowRequest) { $indexNowRequest.Dispose() }
    $indexNowCancellation.Dispose()
  }
}
finally {
  if ($null -ne $httpClient) { $httpClient.Dispose() }
  if ($null -ne $httpHandler) { $httpHandler.Dispose() }
}
