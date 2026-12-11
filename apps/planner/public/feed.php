<?php
/**
 * Same-origin reader for the mirrored ADPMO community calendar.
 *
 * scripts/adpmo-mirror.sh writes aurora.ics next to this file every 10
 * minutes. Serving it through PHP avoids DreamHost's two-day static-file
 * cache, so Planner always sees the current mirror. The source feed is
 * https://adpmo.com/?adpmo_ics=1 (public).
 */
declare(strict_types=1);

header('Content-Type: text/calendar; charset=utf-8');
header('Cache-Control: no-store, no-cache, must-revalidate, max-age=0');
header('Pragma: no-cache');
header('X-Content-Type-Options: nosniff');
header('Access-Control-Allow-Origin: *');
header('Access-Control-Allow-Methods: GET, HEAD, OPTIONS');

if (($_SERVER['REQUEST_METHOD'] ?? 'GET') === 'OPTIONS') {
    http_response_code(204);
    exit;
}

$file = __DIR__ . '/aurora.ics';
if (!is_file($file)) {
    http_response_code(503);
    echo "Calendar mirror is not ready.";
    exit;
}

$body = file_get_contents($file);
if ($body === false || false === strpos($body, 'BEGIN:VCALENDAR')) {
    http_response_code(502);
    echo "Calendar mirror is invalid.";
    exit;
}

header('Content-Length: ' . strlen($body));
echo $body;
