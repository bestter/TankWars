# Tests autonomes de Scripts/notify-indexnow.ps1 avec un serveur HTTP/1.1 local contrôlé.
#Requires -Version 7.4
$ErrorActionPreference = "Stop"

$sourceScriptPath = Join-Path $PSScriptRoot "notify-indexnow.ps1"
if (-not (Test-Path -LiteralPath $sourceScriptPath -PathType Leaf)) {
  throw "Scripts/notify-indexnow.ps1 est introuvable."
}

if (-not ("IndexNowLocalHttpServer" -as [type])) {
  Add-Type -TypeDefinition @'
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

public sealed class IndexNowRecordedRequest {
  public string Method { get; set; }
  public string Target { get; set; }
  public string CacheControl { get; set; }
  public string ContentType { get; set; }
  public string Body { get; set; }
}

public sealed class IndexNowRouteBehavior {
  public string Mode = "normal";
  public string Html = "";
  public int StatusCode = 200;
  public int ExactChunkedBytes = 0;
  public int DelaySuccessAfterAttempts = 0;
  public string StaleHtml = "";
  public string[] RobotsHeaders = Array.Empty<string>();
  public int Attempts = 0;
}

public sealed class IndexNowLocalHttpServer : IDisposable {
  private readonly TcpListener _listener;
  private readonly CancellationTokenSource _cts = new CancellationTokenSource();
  private readonly Task _acceptLoop;

  public int Port { get; private set; }
  public string DefaultMode = "normal";
  public string DefaultHtml = "";
  public int DefaultStatusCode = 200;
  public int ExactChunkedBytes = 0;
  public int OversizedTotalBytes = 768 * 1024;
  public int SlowTotalChunks = 100;
  public int SlowDelayMs = 60;
  public int IndexNowStatusCode = 200;
  public int LastPayloadBytesSent;
  public readonly ConcurrentDictionary<string, IndexNowRouteBehavior> Routes = new ConcurrentDictionary<string, IndexNowRouteBehavior>(StringComparer.Ordinal);
  public readonly ConcurrentQueue<int> PayloadBytesSentPerRequest = new ConcurrentQueue<int>();
  public readonly ConcurrentQueue<IndexNowRecordedRequest> Requests = new ConcurrentQueue<IndexNowRecordedRequest>();
  private readonly object _completionLock = new object();
  private int _completedConnections = 0;
  private long _generation = 0;

  public IndexNowLocalHttpServer() {
    _listener = new TcpListener(IPAddress.Loopback, 0);
    _listener.Start();
    Port = ((IPEndPoint)_listener.LocalEndpoint).Port;
    _acceptLoop = Task.Run(AcceptLoopAsync);
  }

  public void Reset(string mode, string html) {
    DefaultMode = mode;
    DefaultHtml = html ?? "";
    DefaultStatusCode = 200;
    ExactChunkedBytes = 0;
    OversizedTotalBytes = 768 * 1024;
    IndexNowStatusCode = 200;
    Routes.Clear();
    Interlocked.Exchange(ref LastPayloadBytesSent, 0);
    int ignoredCount;
    while (PayloadBytesSentPerRequest.TryDequeue(out ignoredCount)) { }
    IndexNowRecordedRequest ignored;
    while (Requests.TryDequeue(out ignored)) { }
    lock (_completionLock) {
      _generation++;
      _completedConnections = 0;
    }
  }

  public void SetRoute(string path, string mode, string html, int statusCode = 200, int delaySuccessAfterAttempts = 0, string staleHtml = "", string[] robotsHeaders = null) {
    Routes[path] = new IndexNowRouteBehavior {
      Mode = mode,
      Html = html ?? "",
      StatusCode = statusCode,
      DelaySuccessAfterAttempts = delaySuccessAfterAttempts,
      StaleHtml = staleHtml ?? "",
      RobotsHeaders = robotsHeaders ?? Array.Empty<string>()
    };
  }

  public bool WaitForCompletedConnections(int expectedCount, int timeoutMs) {
    long deadline = Environment.TickCount64 + timeoutMs;
    lock (_completionLock) {
      while (_completedConnections < expectedCount) {
        long remaining = deadline - Environment.TickCount64;
        if (remaining <= 0) {
          return false;
        }
        Monitor.Wait(_completionLock, (int)Math.Min(remaining, int.MaxValue));
      }
      return true;
    }
  }

  private void RecordPayloadBytesSent(long generation, int sent, bool enqueuePerRequest) {
    lock (_completionLock) {
      if (generation == _generation) {
        Interlocked.Exchange(ref LastPayloadBytesSent, sent);
        if (enqueuePerRequest) {
          PayloadBytesSentPerRequest.Enqueue(sent);
        }
      }
    }
  }

  private async Task AcceptLoopAsync() {
    while (!_cts.IsCancellationRequested) {
      TcpClient client;
      try {
        client = await _listener.AcceptTcpClientAsync(_cts.Token);
      }
      catch {
        break;
      }
      var ignoredTask = Task.Run(() => HandleClientAsync(client));
    }
  }

  private async Task HandleClientAsync(TcpClient client) {
    long generation;
    lock (_completionLock) {
      generation = _generation;
    }
    try {
      using (client)
      using (NetworkStream stream = client.GetStream()) {
        var req = await ReadRequestAsync(stream, _cts.Token);
        if (req == null) { return; }

        Requests.Enqueue(req);
        string target = req.Target;

        if (target.StartsWith("/indexnow", StringComparison.Ordinal)) {
          await WriteSimpleResponseAsync(stream, IndexNowStatusCode, "OK", "text/plain", Encoding.UTF8.GetBytes("ok"), null);
          return;
        }

        IndexNowRouteBehavior route;
        string mode = DefaultMode;
        string html = DefaultHtml;
        int statusCode = DefaultStatusCode;
        int exactBytes = ExactChunkedBytes;

        if (Routes.TryGetValue(target, out route)) {
          int attempt = Interlocked.Increment(ref route.Attempts);
          mode = route.Mode;
          statusCode = route.StatusCode;
          exactBytes = route.ExactChunkedBytes;
          if (route.DelaySuccessAfterAttempts > 0 && attempt < route.DelaySuccessAfterAttempts) {
            html = route.StaleHtml;
          } else {
            html = route.Html;
          }
        }

        if (mode == "network-drop") {
          return;
        }

        if (mode == "redirect") {
          await WriteSimpleResponseAsync(stream, 302, "Found", "text/plain", Encoding.UTF8.GetBytes("redirect"), "https://example.invalid/");
          return;
        }

        if (mode == "empty") {
          await WriteChunkedHeaderAsync(stream, statusCode);
          await WriteChunkAsync(stream, Array.Empty<byte>());
          return;
        }

        if (mode == "exact-chunked") {
          await WriteChunkedHeaderAsync(stream, 200);
          byte[] payload = CreateSizedHtmlBytes(exactBytes);
          int sent = 0;
          int offset = 0;
          while (offset < payload.Length) {
            int len = Math.Min(16384, payload.Length - offset);
            byte[] slice = new byte[len];
            Buffer.BlockCopy(payload, offset, slice, 0, len);
            await WriteChunkAsync(stream, slice);
            sent += len;
            offset += len;
          }
          await WriteChunkAsync(stream, Array.Empty<byte>());
          RecordPayloadBytesSent(generation, sent, false);
          return;
        }

        if (mode == "oversized-chunked") {
          await WriteChunkedHeaderAsync(stream, 200, false);
          byte[] chunk = new byte[16384];
          for (int i = 0; i < chunk.Length; i++) { chunk[i] = (byte)'a'; }
          int sent = 0;
          try {
            while (sent < OversizedTotalBytes && !_cts.IsCancellationRequested) {
              int len = Math.Min(chunk.Length, OversizedTotalBytes - sent);
              byte[] slice = len == chunk.Length ? chunk : new byte[len];
              if (len != chunk.Length) {
                for (int i = 0; i < slice.Length; i++) { slice[i] = (byte)'a'; }
              }
              await WriteChunkAsync(stream, slice);
              sent += len;
              if (sent >= 262144) {
                await Task.Delay(1, _cts.Token);
              }
            }
            await WriteChunkAsync(stream, Array.Empty<byte>());
          }
          catch {
            // Fermeture précoce attendue lorsque le client interrompt la lecture.
          }
          RecordPayloadBytesSent(generation, sent, true);
          return;
        }

        if (mode == "slow-drip") {
          await WriteChunkedHeaderAsync(stream, 200);
          byte[] piece = Encoding.UTF8.GetBytes("<span>drip</span>");
          int sent = 0;
          try {
            for (int i = 0; i < SlowTotalChunks && !_cts.IsCancellationRequested; i++) {
              await WriteChunkAsync(stream, piece);
              sent += piece.Length;
              await Task.Delay(SlowDelayMs, _cts.Token);
            }
            await WriteChunkAsync(stream, Array.Empty<byte>());
          }
          catch {
            // Fermeture précoce attendue après expiration du délai global client.
          }
          RecordPayloadBytesSent(generation, sent, false);
          return;
        }

        await WriteChunkedHeaderAsync(stream, statusCode, robotsHeaders: route?.RobotsHeaders);
        byte[] bodyBytes = Encoding.UTF8.GetBytes(html);
        if (bodyBytes.Length > 0) {
          await WriteChunkAsync(stream, bodyBytes);
          RecordPayloadBytesSent(generation, bodyBytes.Length, false);
        }
        await WriteChunkAsync(stream, Array.Empty<byte>());
      }
    }
    catch {
      // Ignorer les fermetures de socket côté client pendant les tests négatifs.
    }
    finally {
      lock (_completionLock) {
        if (generation == _generation) {
          _completedConnections++;
          Monitor.PulseAll(_completionLock);
        }
      }
    }
  }

  private static byte[] CreateSizedHtmlBytes(int totalBytes) {
    string prefix = "<link rel=\"canonical\" href=\"https://tankwars-game.com/\"><title>TankWars</title><main>";
    string suffix = "</main>";
    int overhead = Encoding.UTF8.GetByteCount(prefix) + Encoding.UTF8.GetByteCount(suffix);
    int fillerCount = Math.Max(0, totalBytes - overhead);
    string html = prefix + new string('x', fillerCount) + suffix;
    byte[] bytes = Encoding.UTF8.GetBytes(html);
    if (bytes.Length != totalBytes) {
      throw new InvalidOperationException("Taille générée inattendue.");
    }
    return bytes;
  }

  private static async Task<IndexNowRecordedRequest> ReadRequestAsync(NetworkStream stream, CancellationToken token) {
    byte[] buffer = new byte[4096];
    MemoryStream ms = new MemoryStream();
    int headerEnd = -1;
    while (ms.Length < 32768) {
      int read = await stream.ReadAsync(buffer, 0, buffer.Length, token);
      if (read <= 0) { break; }
      ms.Write(buffer, 0, read);
      string text = Encoding.ASCII.GetString(ms.GetBuffer(), 0, (int)ms.Length);
      headerEnd = text.IndexOf("\r\n\r\n", StringComparison.Ordinal);
      if (headerEnd >= 0) {
        break;
      }
    }
    if (headerEnd < 0) { return null; }

    byte[] allBytes = ms.GetBuffer();
    int totalRead = (int)ms.Length;
    string rawHeaders = Encoding.ASCII.GetString(allBytes, 0, headerEnd);
    string[] lines = rawHeaders.Split(new[] { "\r\n" }, StringSplitOptions.None);
    string[] parts = lines[0].Split(' ');
    string method = parts.Length > 0 ? parts[0] : "";
    string target = parts.Length > 1 ? parts[1] : "";
    string cacheControl = null;
    string contentType = null;
    int contentLength = 0;

    for (int i = 1; i < lines.Length; i++) {
      int colon = lines[i].IndexOf(':');
      if (colon > 0) {
        string name = lines[i].Substring(0, colon).Trim();
        string val = lines[i].Substring(colon + 1).Trim();
        if (name.Equals("Cache-Control", StringComparison.OrdinalIgnoreCase)) {
          cacheControl = val;
        } else if (name.Equals("Content-Type", StringComparison.OrdinalIgnoreCase)) {
          contentType = val;
        } else if (name.Equals("Content-Length", StringComparison.OrdinalIgnoreCase)) {
          int.TryParse(val, out contentLength);
        }
      }
    }

    int bodyStart = headerEnd + 4;
    string body = "";
    if (contentLength > 0 && contentLength <= 262144) {
      MemoryStream bodyMs = new MemoryStream();
      int alreadyHave = Math.Min(contentLength, totalRead - bodyStart);
      if (alreadyHave > 0) {
        bodyMs.Write(allBytes, bodyStart, alreadyHave);
      }
      while (bodyMs.Length < contentLength) {
        int need = Math.Min(buffer.Length, contentLength - (int)bodyMs.Length);
        int read = await stream.ReadAsync(buffer, 0, need, token);
        if (read <= 0) { break; }
        bodyMs.Write(buffer, 0, read);
      }
      body = Encoding.UTF8.GetString(bodyMs.ToArray());
    }

    return new IndexNowRecordedRequest {
      Method = method,
      Target = target,
      CacheControl = cacheControl,
      ContentType = contentType,
      Body = body
    };
  }

  private static async Task WriteSimpleResponseAsync(NetworkStream stream, int statusCode, string reason, string contentType, byte[] body, string location) {
    StringBuilder sb = new StringBuilder();
    sb.Append("HTTP/1.1 ").Append(statusCode).Append(' ').Append(reason).Append("\r\n");
    sb.Append("Content-Type: ").Append(contentType).Append("; charset=utf-8\r\n");
    sb.Append("Content-Length: ").Append(body.Length).Append("\r\n");
    if (!string.IsNullOrEmpty(location)) {
      sb.Append("Location: ").Append(location).Append("\r\n");
    }
    sb.Append("Connection: close\r\n\r\n");
    byte[] headers = Encoding.ASCII.GetBytes(sb.ToString());
    await stream.WriteAsync(headers, 0, headers.Length);
    if (body.Length > 0) {
      await stream.WriteAsync(body, 0, body.Length);
    }
    await stream.FlushAsync();
  }

  private static async Task WriteChunkedHeaderAsync(NetworkStream stream, int statusCode, bool closeConnection = true, string[] robotsHeaders = null) {
    string reason = statusCode == 200 ? "OK" : "Status";
    string connectionHeader = closeConnection ? "Connection: close\r\n" : "";
    string robots = "";
    foreach (string value in robotsHeaders ?? Array.Empty<string>()) {
      robots += "X-Robots-Tag: " + value + "\r\n";
    }
    string headers = "HTTP/1.1 " + statusCode + " " + reason + "\r\nContent-Type: text/html; charset=utf-8\r\nTransfer-Encoding: chunked\r\n" + robots + connectionHeader + "\r\n";
    byte[] headerBytes = Encoding.ASCII.GetBytes(headers);
    await stream.WriteAsync(headerBytes, 0, headerBytes.Length);
    await stream.FlushAsync();
  }

  private static async Task WriteChunkAsync(NetworkStream stream, byte[] data) {
    byte[] sizeLine = Encoding.ASCII.GetBytes(data.Length.ToString("X") + "\r\n");
    byte[] crlf = Encoding.ASCII.GetBytes("\r\n");
    byte[] frame = new byte[sizeLine.Length + data.Length + crlf.Length];
    Buffer.BlockCopy(sizeLine, 0, frame, 0, sizeLine.Length);
    if (data.Length > 0) {
      Buffer.BlockCopy(data, 0, frame, sizeLine.Length, data.Length);
    }
    Buffer.BlockCopy(crlf, 0, frame, sizeLine.Length + data.Length, crlf.Length);
    await stream.WriteAsync(frame, 0, frame.Length);
    await stream.FlushAsync();
  }

  public void Dispose() {
    _cts.Cancel();
    try { _listener.Stop(); } catch { }
    try { _acceptLoop.Wait(1000); } catch { }
    _cts.Dispose();
  }
}
'@
}

function Assert-True {
  param([bool]$Condition, [string]$Message)
  if (-not $Condition) { throw $Message }
}

function Write-SingleSitemap {
  param([string]$DistDir)
  $xml = @'
<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://tankwars-game.com/</loc></url>
</urlset>
'@
  [System.IO.File]::WriteAllText((Join-Path $DistDir "sitemap.xml"), $xml, [System.Text.UTF8Encoding]::new($false))
}

function Write-MultiSitemap {
  param([string]$DistDir)
  $xml = @'
<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">
  <url>
    <loc>https://tankwars-game.com/</loc>
    <xhtml:link rel="alternate" hreflang="en" href="https://tankwars-game.com/" />
    <xhtml:link rel="alternate" hreflang="fr" href="https://tankwars-game.com/fr/" />
    <xhtml:link rel="alternate" hreflang="x-default" href="https://tankwars-game.com/" />
  </url>
  <url>
    <loc>https://tankwars-game.com/fr/</loc>
    <xhtml:link rel="alternate" hreflang="en" href="https://tankwars-game.com/" />
    <xhtml:link rel="alternate" hreflang="fr" href="https://tankwars-game.com/fr/" />
    <xhtml:link rel="alternate" hreflang="x-default" href="https://tankwars-game.com/" />
  </url>
  <url>
    <loc>https://tankwars-game.com/guide/</loc>
    <xhtml:link rel="alternate" hreflang="en" href="https://tankwars-game.com/guide/" />
    <xhtml:link rel="alternate" hreflang="fr" href="https://tankwars-game.com/fr/guide/" />
    <xhtml:link rel="alternate" hreflang="x-default" href="https://tankwars-game.com/guide/" />
  </url>
</urlset>
'@
  [System.IO.File]::WriteAllText((Join-Path $DistDir "sitemap.xml"), $xml, [System.Text.UTF8Encoding]::new($false))
}

function Make-PageHtml {
  param(
    [string]$Canonical,
    [string]$Title,
    [string]$MainText,
    [string]$AltEn,
    [string]$AltFr,
    [string]$ModuleSrc = "",
    [string]$JsonLd = '{"@type":"VideoGame","softwareVersion":"0.18.5"}'
  )
  $moduleTag = if ($ModuleSrc) { "<script type=`"module`" src=`"$ModuleSrc`"></script>" } else { "" }
  return @"
<link rel="canonical" href="$Canonical">
<link rel="alternate" hreflang="en" href="$AltEn">
<link rel="alternate" hreflang="fr" href="$AltFr">
<link rel="alternate" hreflang="x-default" href="$AltEn">
<title>$Title</title>
<script type="application/ld+json">$JsonLd</script>
<main>$MainText</main>
$moduleTag
"@
}

$fixtureRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("tankwars-indexnow-tests-" + [guid]::NewGuid().ToString("N"))
$server = $null

try {
  $distDir = Join-Path $fixtureRoot "dist"
  New-Item -ItemType Directory -Path $distDir -Force | Out-Null

  $server = [IndexNowLocalHttpServer]::new()
  $baseUrl = "http://127.0.0.1:$($server.Port)"

  $source = Get-Content -LiteralPath $sourceScriptPath -Raw
  $patched = $source.
    Replace('$publicBaseUrl = $siteUrl', "`$publicBaseUrl = `"$baseUrl/`"").
    Replace('$indexNowApiUrl = "https://api.indexnow.org/indexnow"', "`$indexNowApiUrl = `"$baseUrl/indexnow`"").
    Replace('$httpHandler.AllowAutoRedirect = $false', '$httpHandler.AllowAutoRedirect = $false; $httpHandler.UseProxy = $false').
    Replace('$requestTimeout = [TimeSpan]::FromSeconds(5)', '$requestTimeout = [TimeSpan]::FromMilliseconds(300)').
    Replace('Start-Sleep -Seconds 2', 'Start-Sleep -Milliseconds 20')

  Assert-True ($patched.Contains("`"$baseUrl/`"") -and $patched.Contains("`"$baseUrl/indexnow`"") -and $patched.Contains("UseProxy = `$false") -and $patched.Contains("FromMilliseconds(300)") -and $patched.Contains("Start-Sleep -Milliseconds 20")) "Points de patch absents dans notify-indexnow.ps1."
  $scriptUnderTest = Join-Path $fixtureRoot "notify-indexnow.ps1"
  [System.IO.File]::WriteAllText($scriptUnderTest, $patched, [System.Text.UTF8Encoding]::new($false))

  $indexNowKey = "b" * 64
  [System.IO.File]::WriteAllText((Join-Path $distDir "$indexNowKey.txt"), $indexNowKey, [System.Text.UTF8Encoding]::new($false))

  # === Tests multi-URLs ===
  Write-MultiSitemap -DistDir $distDir
  New-Item -ItemType Directory -Path (Join-Path $distDir "fr") -Force | Out-Null
  New-Item -ItemType Directory -Path (Join-Path $distDir "guide") -Force | Out-Null

  $homeNew = Make-PageHtml -Canonical "https://tankwars-game.com/" -Title "TankWars EN" -MainText "New home EN" -AltEn "https://tankwars-game.com/" -AltFr "https://tankwars-game.com/fr/" -ModuleSrc "/assets/index-new.js"
  $homeOld = Make-PageHtml -Canonical "https://tankwars-game.com/" -Title "TankWars EN" -MainText "Old home EN" -AltEn "https://tankwars-game.com/" -AltFr "https://tankwars-game.com/fr/" -ModuleSrc "/assets/index-old.js"
  $frNew = Make-PageHtml -Canonical "https://tankwars-game.com/fr/" -Title "TankWars FR" -MainText "Accueil FR" -AltEn "https://tankwars-game.com/" -AltFr "https://tankwars-game.com/fr/" -ModuleSrc "/assets/index-new.js"
  $guideNew = Make-PageHtml -Canonical "https://tankwars-game.com/guide/" -Title "Guide" -MainText "Step 1" -AltEn "https://tankwars-game.com/guide/" -AltFr "https://tankwars-game.com/fr/guide/" -JsonLd '{"@type":"HowTo","name":"Guide"}'

  [System.IO.File]::WriteAllText((Join-Path $distDir "index.html"), $homeNew, [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::WriteAllText((Join-Path $distDir "fr/index.html"), $frNew, [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::WriteAllText((Join-Path $distDir "guide/index.html"), $guideNew, [System.Text.UTF8Encoding]::new($false))

  # 1. Première publication multi-URL : / modifiée, /fr/ servait l'ancien accueil (SPA fallback), /guide/ était en 404
  $server.Reset("normal", "")
  $server.SetRoute("/", "normal", $homeOld)
  $server.SetRoute("/fr/", "normal", $homeOld) # Ancien accueil SPA sans canonique /fr/
  $server.SetRoute("/guide/", "normal", "Not found", 404)
  $prevFirst = & $scriptUnderTest -Snapshot -DistPath $distDir
  $prevJson = ConvertFrom-Json -InputObject $prevFirst -AsHashtable
  Assert-True ($prevJson.pages["https://tankwars-game.com/"].status -eq "present") "/ doit être present."
  Assert-True ($prevJson.pages["https://tankwars-game.com/fr/"].status -eq "missing") "/fr/ (ancien SPA fallback) doit être missing."
  Assert-True ($prevJson.pages["https://tankwars-game.com/guide/"].status -eq "missing") "/guide/ (404) doit être missing."

  $server.Reset("normal", "")
  $server.SetRoute("/", "normal", $homeNew)
  $server.SetRoute("/fr/", "normal", $frNew)
  $server.SetRoute("/guide/", "normal", $guideNew)
  $server.IndexNowStatusCode = 202
  $output = (& $scriptUnderTest -DistPath $distDir -PreviousContent $prevFirst 6>&1 | Out-String)
  Assert-True ($output -match '3 URL\(s\) reçue\(s\), validation de la clé en attente') "Réponse 202 multi-URLs attendue. $output"
  $posts = @($server.Requests.ToArray() | Where-Object { $_.Method -eq "POST" -and $_.Target -eq "/indexnow" })
  Assert-True ($posts.Count -eq 1) "Un seul POST attendu, reçu $($posts.Count)."
  $postBody = ConvertFrom-Json -InputObject $posts[0].Body
  Assert-True ($postBody.host -eq "tankwars-game.com") "host inattendu : $($postBody.host)"
  Assert-True ($postBody.key -eq $indexNowKey) "key inattendue"
  Assert-True ($postBody.keyLocation -eq "https://tankwars-game.com/$indexNowKey.txt") "keyLocation inattendue"
  Assert-True (($postBody.urlList -join ',') -eq "https://tankwars-game.com/,https://tankwars-game.com/fr/,https://tankwars-game.com/guide/") "urlList inattendue : $($postBody.urlList -join ',')"
  Write-Output "PASS : première publication multi-URLs (404 + ancien accueil SPA, 1 POST JSON, HTTP 202)"

  # 2. Aucun changement (avec bruit de build : module Vite renommé + script analytique)
  $server.Reset("normal", "")
  $analytics = '<script defer src="https://static.cloudflareinsights.com/beacon.min.js" data-cf-beacon=''{"token":"test"}''></script>'
  $server.SetRoute("/", "normal", ($homeNew.Replace("index-new.js", "index-old.js") + $analytics))
  $server.SetRoute("/fr/", "normal", ($frNew.Replace("index-new.js", "index-old.js") + $analytics))
  $server.SetRoute("/guide/", "normal", ($guideNew + $analytics))
  $prevUnchanged = & $scriptUnderTest -Snapshot -DistPath $distDir
  $server.Reset("normal", "")
  $output = (& $scriptUnderTest -DistPath $distDir -PreviousContent $prevUnchanged 6>&1 | Out-String)
  Assert-True ($output -match "IndexNow : contenu inchangé\.") "Message inchangé absent. $output"
  Assert-True ($server.Requests.IsEmpty) "Aucune requête attendue quand seul le module/analytique change."
  Write-Output "PASS : aucun changement malgré renommage module Vite et script analytique"

  # 3. Seuls les liens alternatifs hreflang changent sur une page (1 seule URL soumise en tableau JSON)
  $server.Reset("normal", "")
  $server.SetRoute("/", "normal", $homeNew)
  $server.SetRoute("/fr/", "normal", $frNew)
  $guideOldAlt = $guideNew.Replace('href="https://tankwars-game.com/fr/guide/"', 'href="https://tankwars-game.com/fr/old-guide/"')
  $server.SetRoute("/guide/", "normal", $guideOldAlt)
  $prevAlt = & $scriptUnderTest -Snapshot -DistPath $distDir
  $server.Reset("normal", "")
  $server.SetRoute("/guide/", "normal", $guideNew)
  $output = (& $scriptUnderTest -DistPath $distDir -PreviousContent $prevAlt 6>&1 | Out-String)
  $posts = @($server.Requests.ToArray() | Where-Object { $_.Method -eq "POST" })
  Assert-True ($posts.Count -eq 1) "Un POST attendu pour alternatifs seuls."
  Assert-True ($posts[0].Body -match '"urlList":\["https://tankwars-game\.com/guide/"\]') "urlList doit rester un tableau JSON à 1 élément : $($posts[0].Body)"
  Write-Output "PASS : alternatifs hreflang seuls sur une page (tableau JSON à 1 URL)"

  # 3b. Changements de navigation dans <header> et <footer> détectés, mais nom haché d'un JS ignoré
  $guideHeader = '<header class="doc-header"><a href="/?lng=en">TankWars</a><a href="/fr/guide/">Français</a></header>'
  $guideFooter = '<footer class="doc-footer"><a href="/?lng=en">Play now</a><a href="/contact/?lng=en">Contact</a></footer>'
  $guideWithNavNew = $guideNew + "`n" + $guideHeader + "`n" + $guideFooter + "`n" + '<script type="module" src="/assets/guide-new123.js"></script>'
  $guideFile = Join-Path $distDir "guide/index.html"
  try {
    [System.IO.File]::WriteAllText($guideFile, $guideWithNavNew, [System.Text.UTF8Encoding]::new($false))

    # Cas A : seul le href du lien Contact dans <footer> change (libellé Contact identique)
    $server.Reset("normal", "")
    $server.SetRoute("/", "normal", $homeNew)
    $server.SetRoute("/fr/", "normal", $frNew)
    $server.SetRoute("/guide/", "normal", $guideWithNavNew.Replace('href="/contact/?lng=en"', 'href="/contact/?lng=fr"'))
    $prevFooter = & $scriptUnderTest -Snapshot -DistPath $distDir
    $server.Reset("normal", "")
    $server.SetRoute("/guide/", "normal", $guideWithNavNew)
    $output = (& $scriptUnderTest -DistPath $distDir -PreviousContent $prevFooter 6>&1 | Out-String)
    $posts = @($server.Requests.ToArray() | Where-Object { $_.Method -eq "POST" })
    Assert-True ($posts.Count -eq 1) "Un POST attendu quand seul le href Contact du pied de page change."
    Assert-True ($posts[0].Body -match '"urlList":\["https://tankwars-game\.com/guide/"\]') "urlList inattendue pour changement footer : $($posts[0].Body)"

    # Cas B : changement pertinent dans <header> (lien de navigation)
    $server.Reset("normal", "")
    $server.SetRoute("/", "normal", $homeNew)
    $server.SetRoute("/fr/", "normal", $frNew)
    $server.SetRoute("/guide/", "normal", $guideWithNavNew.Replace('href="/fr/guide/"', 'href="/fr/ancien-guide/"'))
    $prevHeader = & $scriptUnderTest -Snapshot -DistPath $distDir
    $server.Reset("normal", "")
    $server.SetRoute("/guide/", "normal", $guideWithNavNew)
    $output = (& $scriptUnderTest -DistPath $distDir -PreviousContent $prevHeader 6>&1 | Out-String)
    $posts = @($server.Requests.ToArray() | Where-Object { $_.Method -eq "POST" })
    Assert-True ($posts.Count -eq 1) "Un POST attendu quand la navigation d’en-tête change."
    Assert-True ($posts[0].Body -match '"urlList":\["https://tankwars-game\.com/guide/"\]') "urlList inattendue pour changement header : $($posts[0].Body)"

    # Cas C : seul le nom haché d'un fichier JS change (lot vide attendu)
    $server.Reset("normal", "")
    $server.SetRoute("/", "normal", $homeNew.Replace("index-new.js", "index-old999.js"))
    $server.SetRoute("/fr/", "normal", $frNew.Replace("index-new.js", "index-old999.js"))
    $server.SetRoute("/guide/", "normal", $guideWithNavNew.Replace("guide-new123.js", "guide-old999.js"))
    $prevJsHashOnly = & $scriptUnderTest -Snapshot -DistPath $distDir
    $server.Reset("normal", "")
    $output = (& $scriptUnderTest -DistPath $distDir -PreviousContent $prevJsHashOnly 6>&1 | Out-String)
    Assert-True ($output -match "IndexNow : contenu inchangé\.") "Lot vide attendu quand seul le hash JS change. $output"
    Assert-True ($server.Requests.IsEmpty) "Aucune requête attendue quand seul le hash JS change."
    Write-Output "PASS : détection navigation <header>/<footer> et exclusion du bruit de hash JS"
  }
  finally {
    [System.IO.File]::WriteAllText($guideFile, $guideNew, [System.Text.UTF8Encoding]::new($false))
  }

  # 4. Lot partiellement confirmé avec reprise sur une page et avertissement sur l'autre
  $server.Reset("normal", "")
  $server.SetRoute("/", "normal", $homeOld)
  $server.SetRoute("/fr/", "normal", $frNew.Replace("Accueil FR", "Ancien FR"))
  $server.SetRoute("/guide/", "normal", $guideNew.Replace("Step 1", "Old Step"))
  $prevPartial = & $scriptUnderTest -Snapshot -DistPath $distDir

  $server.Reset("normal", "")
  $server.SetRoute("/", "normal", $homeNew, 200, 2, $homeOld) # Reprise à la 2e tentative
  $server.SetRoute("/fr/", "normal", $frNew.Replace("Accueil FR", "Ancien FR")) # Reste périmée
  $server.SetRoute("/guide/", "normal", $guideNew) # Confirmée dès le 1er essai (sans module Vite)
  $warnings = @()
  $output = (& $scriptUnderTest -DistPath $distDir -PreviousContent $prevPartial 3>&1 6>&1 | ForEach-Object {
    if ($_ -is [System.Management.Automation.WarningRecord]) { $warnings += $_.Message }
    else { $_ }
  } | Out-String)
  Assert-True (($warnings -join "`n") -match 'https://tankwars-game\.com/fr/') "Un avertissement doit nommer /fr/ périmée. $($warnings -join '; ')"
  $posts = @($server.Requests.ToArray() | Where-Object { $_.Method -eq "POST" })
  Assert-True ($posts.Count -eq 1) "Un seul POST attendu pour le lot partiel confirmé."
  $postBody = ConvertFrom-Json -InputObject $posts[0].Body
  Assert-True (($postBody.urlList -join ',') -eq "https://tankwars-game.com/,https://tankwars-game.com/guide/") "Seules / et /guide/ confirmées doivent être soumises : $($postBody.urlList -join ',')"
  Write-Output "PASS : lot partiellement confirmé, reprise bornée et avertissement"

  # 5. Distinction 404 vs erreur de lecture dans -Snapshot + échec réseau complet
  $server.Reset("normal", "")
  $server.SetRoute("/", "normal", $homeNew)
  $server.SetRoute("/fr/", "normal", "unavailable", 503)
  $server.SetRoute("/guide/", "normal", "Not found", 404)
  $mixedSnap = & $scriptUnderTest -Snapshot -DistPath $distDir
  $mixedObj = ConvertFrom-Json -InputObject $mixedSnap -AsHashtable
  Assert-True ($mixedObj.pages["https://tankwars-game.com/"].status -eq "present") "status present attendu"
  Assert-True ($mixedObj.pages["https://tankwars-game.com/fr/"].status -eq "error") "503 doit être status error (pas missing)"
  Assert-True ($mixedObj.pages["https://tankwars-game.com/guide/"].status -eq "missing") "404 doit être status missing"

  $server.Reset("network-drop", "")
  $threw = $false
  try {
    & $scriptUnderTest -Snapshot -DistPath $distDir | Out-Null
  } catch {
    $threw = $true
  }
  Assert-True $threw "Une panne réseau totale doit lever une exception dans -Snapshot."
  Write-Output "PASS : distinction 404 vs erreur de lecture et échec réseau"

  # Les pages noindex restent candidates si un futur déploiement les rend indexables.
  $frNoIndex = '<META CONTENT=''follow, NO&#73;NDEX'' NAME=Robots>' + $frNew
  $homeIndexable = '<!-- <meta name="robots" content="noindex"> --><script>const sample = ''<meta name="robots" content="none">'';</script>' + $homeNew
  $blockedHeaders = [string[]]@('max-image-preview: none', 'noimageindex, Bingbot: NoIndex')
  $server.Reset("normal", "")
  $server.SetRoute("/", "normal", $homeIndexable, 200, 0, "", [string[]]@('max-image-preview: none, noimageindex'))
  $server.SetRoute("/fr/", "normal", $frNoIndex)
  $server.SetRoute("/guide/", "normal", $guideNew, 200, 0, "", $blockedHeaders)
  $robotsSnapshot = & $scriptUnderTest -Snapshot -DistPath $distDir
  $robotsPages = (ConvertFrom-Json -InputObject $robotsSnapshot -AsHashtable).pages
  Assert-True ($robotsPages["https://tankwars-game.com/"].status -eq "present") "Les directives sans noindex et les exemples inertes ne bloquent pas /."
  Assert-True ($robotsPages["https://tankwars-game.com/fr/"].status -eq "missing") "La balise robots noindex doit rendre /fr/ manquante dans le cliché."
  Assert-True ($robotsPages["https://tankwars-game.com/guide/"].status -eq "missing") "X-Robots-Tag noindex doit rendre /guide/ manquante dans le cliché."

  $warnings = (& $scriptUnderTest -DistPath $distDir 3>&1 | Where-Object { $_ -is [System.Management.Automation.WarningRecord] }) -join "`n"
  $posts = @($server.Requests.ToArray() | Where-Object { $_.Method -eq "POST" })
  Assert-True ($posts.Count -eq 1) "Un seul POST attendu pour la page indexable."
  $postBody = ConvertFrom-Json -InputObject $posts[0].Body
  Assert-True (($postBody.urlList -join ',') -eq "https://tankwars-game.com/") "Le lot doit exclure les deux pages noindex : $($postBody.urlList -join ',')"
  Assert-True ($warnings -match '/fr/\).*noindex' -and $warnings -match '/guide/\).*noindex') "Un avertissement noindex est attendu pour chaque URL exclue. $warnings"

  $server.Reset("normal", "")
  $server.SetRoute("/fr/", "normal", $frNew)
  $server.SetRoute("/guide/", "normal", $guideNew)
  & $scriptUnderTest -DistPath $distDir -PreviousContent $robotsSnapshot
  $posts = @($server.Requests.ToArray() | Where-Object { $_.Method -eq "POST" })
  Assert-True ($posts.Count -eq 1) "Un POST attendu après le retrait de noindex."
  $postBody = ConvertFrom-Json -InputObject $posts[0].Body
  Assert-True (($postBody.urlList -join ',') -eq "https://tankwars-game.com/fr/,https://tankwars-game.com/guide/") "Les pages redevenues indexables doivent être soumises même si leur contenu est identique."

  $frFile = Join-Path $distDir "fr/index.html"
  try {
    [System.IO.File]::WriteAllText($frFile, $frNoIndex)
    $server.Reset("normal", "")
    $server.SetRoute("/", "normal", $homeNew)
    $server.SetRoute("/guide/", "normal", $guideNew)
    $warnings = (& $scriptUnderTest -DistPath $distDir 3>&1 | Where-Object { $_ -is [System.Management.Automation.WarningRecord] }) -join "`n"
    $frRequests = @($server.Requests.ToArray() | Where-Object { $_.Target -eq "/fr/" })
    Assert-True ($frRequests.Count -eq 0 -and $warnings -match "exclue de l’indexation dans le build.*?/fr/") "La page locale noindex doit être signalée et écartée avant toute requête."
  }
  finally {
    [System.IO.File]::WriteAllText($frFile, $frNew)
  }
  Write-Output "PASS : exclusion noindex (HTML et HTTP), avertissements et reprise après retrait"

  # === Tests historiques mono-URL (JSON-LD, bornes taille, slow-drip, 302, HTML pathologique) ===
  Write-SingleSitemap -DistDir $distDir
  $publishedHtml = @'
<link rel="canonical" href="https://tankwars-game.com/">
<title>TankWars</title>
<script type="application/ld+json">{"@type":"Organization","name":"Test"}</script>
<script id="game" type='application/ld+json'>
  {"@type": "VideoGame", "softwareVersion": "0.18.1"}
</script>
<main>Nouvel aperçu</main>
<script type="module" src="/assets/index-new.js"></script>
'@
  $oldStructuredDataHtml = $publishedHtml.Replace("0.18.1", "0.18.0")
  [System.IO.File]::WriteAllText((Join-Path $distDir "index.html"), $publishedHtml, [System.Text.UTF8Encoding]::new($false))

  $server.Reset('normal', $publishedHtml)
  Push-Location -LiteralPath $fixtureRoot
  try {
    $snapshot = ConvertFrom-Json -AsHashtable -InputObject (& $scriptUnderTest -Snapshot -DistPath dist)
    Assert-True ($snapshot.pages.Count -eq 1 -and $snapshot.pages['https://tankwars-game.com/'].status -eq 'present') "Le cliché doit lire le sitemap du dossier dist relatif à l’emplacement PowerShell."
    & $scriptUnderTest -DistPath dist
  }
  finally {
    Pop-Location
  }
  $posts = @($server.Requests.ToArray() | Where-Object { $_.Method -eq 'POST' -and $_.Target -eq '/indexnow' })
  Assert-True ($posts.Count -eq 1) "Un POST local est attendu pour le build relatif."
  $payload = ConvertFrom-Json -InputObject $posts[0].Body
  Assert-True ($payload.key -ceq $indexNowKey -and ($payload.urlList -join ',') -ceq 'https://tankwars-game.com/') "La soumission doit utiliser la page et la clé du même build relatif."
  Write-Output "PASS : cliché et soumission avec -DistPath dist après un changement d’emplacement PowerShell"

  foreach ($case in @(
    @{ Headers = @('googlebot: nofollow, noindex'); Status = 'present' }
    @{ Headers = @('Bingbot: nofollow, none'); Status = 'missing' }
    @{ Headers = @('bingbot: follow, other-bot: noindex, none'); Status = 'present' }
    @{ Headers = @('googlebot: noindex, bingbot: follow, noindex'); Status = 'missing' }
    @{ Headers = @('googlebot: follow', 'noindex'); Status = 'missing' }
    @{ Headers = @('max-image-preview: none, noindex'); Status = 'missing' }
    @{ Headers = @('unavailable_after: Fri, 25 Jun 2032 15:00:00 GMT, noindex'); Status = 'missing' }
  )) {
    $server.Reset('normal', '')
    $server.SetRoute('/', 'normal', $publishedHtml, 200, 0, '', [string[]]$case.Headers)
    $robotScope = ConvertFrom-Json -AsHashtable -InputObject (& $scriptUnderTest -Snapshot -DistPath $distDir)
    Assert-True ($robotScope.pages['https://tankwars-game.com/'].status -eq $case.Status) "Portée X-Robots-Tag incorrecte pour $($case.Headers -join ' | ')."
  }
  Write-Output "PASS : portée des robots avec directives combinées et en-têtes distincts"

  foreach ($previous in @('', '{invalid', '{"version":2,"pages":{}}',
                           '{"version":1,"pages":{"example":{"status":"present"}}}')) {
    $server.Reset('normal', $publishedHtml)
    $warnings = @()
    & $scriptUnderTest -DistPath $distDir -PreviousContent $previous -WarningVariable warnings -WarningAction SilentlyContinue 6>$null
    $expectedWarnings = if ($previous.Length -eq 0) { 0 } else { 1 }
    Assert-True ($warnings.Count -eq $expectedWarnings) "Nombre d’avertissements incorrect pour le cliché précédent."
    if ($expectedWarnings) {
      Assert-True ($warnings[0].Message -match 'cliché précédent.*revérifiées' -and -not $warnings[0].Message.Contains($previous)) "Le diagnostic doit annoncer la reprise sans recopier le cliché."
    }
    $posts = @($server.Requests.ToArray() | Where-Object { $_.Method -eq 'POST' })
    Assert-True ($posts.Count -eq 1) "Le build doit être confirmé et soumis après la reprise."
  }
  Write-Output "PASS : avertissement sur cliché illisible ou incompatible et vérification du build"

  # 6. Seul un bloc JSON-LD change
  $server.Reset("normal", $oldStructuredDataHtml)
  $structuredDataSnapshot = & $scriptUnderTest -Snapshot -DistPath $distDir
  Assert-True ($structuredDataSnapshot.Contains('\"name\":\"Test\"') -or $structuredDataSnapshot.Contains('"name":"Test"')) "Le cliché doit inclure le JSON-LD."
  $server.Reset("normal", $publishedHtml)
  $output = (& $scriptUnderTest -DistPath $distDir -PreviousContent $structuredDataSnapshot 6>&1 | Out-String)
  Assert-True ($output -match 'URL\(s\) soumise\(s\)') "Une mise à jour JSON-LD seule doit soumettre l’accueil. $output"
  $posts = @($server.Requests.ToArray() | Where-Object { $_.Method -eq "POST" })
  Assert-True ($posts.Count -eq 1 -and $posts[0].Target -eq "/indexnow") "POST /indexnow attendu."
  Write-Output "PASS : modification du JSON-LD uniquement"

  # 7. Bornes exactes 262144 / 262145 et oversized-chunked
  $maxAllowedOversizedBytes = 512 * 1024
  $server.Reset("oversized-chunked", "")
  $threw = $false
  try {
    & $scriptUnderTest -Snapshot -DistPath $distDir | Out-Null
  } catch {
    $threw = $true
    Assert-True ($_.Exception.Message -eq "La réponse de la page publique est vide ou anormalement volumineuse.") "Message taille dépassée inattendu : $($_.Exception.Message)"
  }
  Assert-True $threw "Erreur attendue pour réponse volumineuse."
  Assert-True ($server.WaitForCompletedConnections(1, 5000)) "Connexion serveur non fermée."
  Assert-True ($server.LastPayloadBytesSent -ge 262144 -and $server.LastPayloadBytesSent -le $maxAllowedOversizedBytes) "Volume envoyé hors bornes."

  $server.Reset("exact-chunked", "")
  $server.ExactChunkedBytes = 262144
  $content262144 = & $scriptUnderTest -Snapshot -DistPath $distDir
  Assert-True ($content262144 -match '<title>TankWars</title>') "262144 octets doit être accepté."

  $server.Reset("exact-chunked", "")
  $server.ExactChunkedBytes = 262145
  $threw = $false
  try {
    & $scriptUnderTest -Snapshot -DistPath $distDir | Out-Null
  } catch {
    $threw = $true
  }
  Assert-True $threw "262145 octets doit être rejeté."
  Write-Output "PASS : bornes exactes 262144 / 262145 et interruption flux volumineux"

  # 8. Réponse lente, redirection 302 et HTML pathologique
  $server.Reset("slow-drip", "")
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  $threw = $false
  try { & $scriptUnderTest -Snapshot -DistPath $distDir | Out-Null } catch { $threw = $true }
  $sw.Stop()
  Assert-True ($threw -and $sw.Elapsed.TotalSeconds -lt 2) "Réponse lente non interrompue à temps."

  $server.Reset("redirect", "")
  $threw = $false
  try { & $scriptUnderTest -Snapshot -DistPath $distDir | Out-Null } catch {
    $threw = $true
    Assert-True ($_.Exception.Message -match 'HTTP 302') "Message HTTP 302 attendu."
  }
  Assert-True $threw "Redirection 302 doit être refusée."

  $pathologicalHtml = ("<script " * 15000) + ("<main>" * 15000)
  $server.Reset("normal", $pathologicalHtml)
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  $res = & $scriptUnderTest -Snapshot -DistPath $distDir
  $sw.Stop()
  Assert-True ($sw.Elapsed.TotalSeconds -lt 2) "HTML pathologique trop lent."
  $resObj = ConvertFrom-Json -InputObject $res -AsHashtable
  Assert-True ($resObj.pages["https://tankwars-game.com/"].status -eq "missing") "HTML sans canonique doit être missing."
  Write-Output "PASS : réponse lente, 302 non suivie et HTML pathologique"

  # 9. Commentaires/scripts ignorés pour canonique et contenu, entités HTML décodées, 100 % noindex, et rejet sitemap
  $commentHtml = '<!-- <link rel="canonical" href="https://wrong.example/"> --><script>const fake = ''<link rel="canonical" href="https://wrong.example/">'';</script><!-- <title>Faux titre</title> --><!-- <script type="application/ld+json">{"@type":"FakeCommented"}</script> --><link rel="canonical" href="https&#58;&#47;&#47;tankwars-game.com/"><title>TankWars</title><main>Nouvel aperçu</main><script type="module" src="/assets/index-new.js"></script>'
  $server.Reset("normal", $commentHtml)
  $commentSnap = ConvertFrom-Json -InputObject (& $scriptUnderTest -Snapshot -DistPath $distDir) -AsHashtable
  $homeSnap = $commentSnap.pages["https://tankwars-game.com/"]
  Assert-True ($homeSnap.status -eq "present") "Un faux link dans un commentaire/script et des entités HTML dans href doivent rester valides."
  Assert-True (-not $homeSnap.content.Contains("Faux titre")) "Un titre commenté ne doit pas polluer Get-IndexableContent."
  Assert-True (-not $homeSnap.content.Contains("FakeCommented")) "Un script JSON-LD commenté ne doit pas être extrait dans Get-IndexableContent."

  $canonical = 'https://tankwars-game.com/'
  $link = "<link rel='canonical' href='$canonical'>"
  foreach ($case in @(
    @{ Html = $link + $link; Status = 'missing' }
    @{ Html = "<link rel='canonical'href='$canonical'>"; Status = 'present' }
    @{ Html = "<meta name='robots'content='noindex'>$link"; Status = 'missing' }
    @{ Html = "<link REL='alternate canonical' rel='alternate' HREF='$canonical' href='/wrong'>"; Status = 'present' }
    @{ Html = "<link rel='alternate' rel='canonical' href='$canonical'>"; Status = 'missing' }
    @{ Html = "<link rel='canonical' href='/wrong' href='$canonical'>"; Status = 'missing' }
    @{ Html = "<link rel rel='canonical' href='$canonical'>"; Status = 'missing' }
    @{ Html = "<link rel='canonical' href href='$canonical'>"; Status = 'missing' }
  )) {
    $server.Reset('normal', $case.Html)
    $snapshot = ConvertFrom-Json -AsHashtable -InputObject (& $scriptUnderTest -Snapshot -DistPath $distDir)
    Assert-True ($snapshot.pages[$canonical].status -eq $case.Status) "Canonique inattendue pour $($case.Html)"
  }

  $singleIndexFile = Join-Path $distDir "index.html"
  try {
    [System.IO.File]::WriteAllText($singleIndexFile, '<!-- <script type="module" src="/assets/index-commented-build.js"></script> --><script>const fake = ''<script type="module" src="/assets/index-inline-build.js">'';</script>' + $publishedHtml, [System.Text.UTF8Encoding]::new($false))
    $server.Reset("normal", '<!-- <script type="module" src="/assets/index-commented-live.js"></script> --><script>const fake = ''<script type="module" src="/assets/index-inline-live.js">'';</script>' + $publishedHtml)
    & $scriptUnderTest -DistPath $distDir
    $posts = @($server.Requests.ToArray() | Where-Object { $_.Method -eq "POST" })
    Assert-True ($posts.Count -eq 1) "Un POST attendu quand un script module commenté ou inline précède le vrai module Vite."
    $postBody = ConvertFrom-Json -InputObject $posts[0].Body
    Assert-True (($postBody.urlList -join ',') -eq "https://tankwars-game.com/") "Le module Vite réel doit être confirmé malgré un script module commenté ou inline : $($postBody.urlList -join ',')"

    foreach ($scriptVariant in @(
      "<script type='module'src='/assets/index-new.js'></script>",
      "<script TYPE=MODULE SRC=/assets/index-new.js></script>",
      "<script type type='module' src='/assets/fake.js'></script><script type='module' type='text/plain' src='&#47;assets&#47;index-new.js' src='/assets/wrong.js'></script>"
    )) {
      $variantHtml = $publishedHtml.Replace('<script type="module" src="/assets/index-new.js"></script>', $scriptVariant)
      [System.IO.File]::WriteAllText($singleIndexFile, $variantHtml, [System.Text.UTF8Encoding]::new($false))
      $server.Reset("normal", $variantHtml)
      & $scriptUnderTest -DistPath $distDir
      $variantPosts = @($server.Requests.ToArray() | Where-Object { $_.Method -eq "POST" })
      Assert-True ($variantPosts.Count -eq 1) "Un POST attendu pour la variante script : $scriptVariant"
    }
  }
  finally {
    [System.IO.File]::WriteAllText($singleIndexFile, $publishedHtml, [System.Text.UTF8Encoding]::new($false))
  }

  try {
    [System.IO.File]::WriteAllText($singleIndexFile, '<meta name="robots" content="noindex">' + $publishedHtml, [System.Text.UTF8Encoding]::new($false))
    $threw = $false
    try {
      & $scriptUnderTest -DistPath $distDir 3>$null | Out-Null
    } catch {
      $threw = $true
      Assert-True ($_.Exception.Message -match 'indexable') "Erreur attendue sur build 100 % noindex : $($_.Exception.Message)"
    }
    Assert-True $threw "Un build 100 % noindex doit lever une exception."
  }
  finally {
    [System.IO.File]::WriteAllText($singleIndexFile, $publishedHtml, [System.Text.UTF8Encoding]::new($false))
  }

  $sitemapFile = Join-Path $distDir "sitemap.xml"
  foreach ($badLoc in @('https://tankwars-game.com/../secret/', 'https://tankwars-game.com/fr/contact/', 'https://tankwars-game.com/page.html',
                        'https://tankwars-game.com//guide/', 'https://tankwars-game.com/fr//guide/', 'https://tankwars-game.com/a b/',
                        'https://tankwars-game.com/fr', 'https://tankwars-game.com/guide')) {
    $server.Reset('normal', $publishedHtml)
    [System.IO.File]::WriteAllText($sitemapFile, "<urlset xmlns=`"http://www.sitemaps.org/schemas/sitemap/0.9`"><url><loc>$badLoc</loc></url></urlset>", [System.Text.UTF8Encoding]::new($false))
    $threw = $false
    try {
      & $scriptUnderTest -Snapshot -DistPath $distDir | Out-Null
    } catch {
      $threw = $true
    }
    Assert-True $threw "Le sitemap doit rejeter l’URL invalide : $badLoc"
    Assert-True $server.Requests.IsEmpty "Le sitemap doit être validé avant tout accès HTTP : $badLoc"
  }
  Write-Output "PASS : commentaires/entités HTML, build 100 % noindex et rejet des URLs sitemap invalides"

  Write-Output "Tous les scénarios HTTP locaux IndexNow multi-URLs ont réussi."
}
finally {
  if ($null -ne $server) { $server.Dispose() }
  $resolvedFixture = [System.IO.Path]::GetFullPath($fixtureRoot)
  $tempRoot = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath()).TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
  if ($resolvedFixture.StartsWith($tempRoot, [System.StringComparison]::OrdinalIgnoreCase) -and (Split-Path -Leaf $resolvedFixture) -match '^tankwars-indexnow-tests-[a-f0-9]{32}$') {
    if (Test-Path -LiteralPath $resolvedFixture) {
      Remove-Item -LiteralPath $resolvedFixture -Recurse -Force
    }
  }
}
