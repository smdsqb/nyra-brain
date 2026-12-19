#!/usr/bin/env bash
# scripts/smoke.sh — end-to-end HTTP smoke test for the Nyra brain.
# Usage: BASE=http://localhost:3000 ./scripts/smoke.sh
# Works WITHOUT GEMINI_API_KEY: /api/session and /api/parse-label are expected
# to return graceful errors; everything else exercises the real flows.
set -u
BASE="${BASE:-http://localhost:3000}"
PASS=0; FAIL=0

check() { # name, expected_substring, actual_response
  local name="$1" expect="$2" body="$3"
  if printf '%s' "$body" | grep -q "$expect"; then
    echo "PASS  $name"; PASS=$((PASS+1))
  else
    echo "FAIL  $name — expected '$expect' in: $(printf '%s' "$body" | head -c 300)"; FAIL=$((FAIL+1))
  fi
}

J() { curl -s -X "$1" "$BASE$2" -H 'Content-Type: application/json' ${3:+-d "$3"}; }

echo "== schedule =="
check "POST schedule (2 items)" '"drugGeneric":"metformin"' "$(J POST /api/schedule '[{"drugGeneric":"Metformin","brandAliases":["Glycomet"],"strengthMg":500,"form":"tablet","times":["morning","evening"],"courseEndDate":"2027-06-30"},{"drugGeneric":"telmisartan","brandAliases":["Telma 40"],"strengthMg":40,"form":"tablet","times":["morning"],"courseEndDate":"2027-06-30"}]')"
check "GET schedule" '"schedule":\[{' "$(J GET /api/schedule)"
check "POST schedule invalid" '"errors"' "$(J POST /api/schedule '{"drugGeneric":"","strengthMg":10,"times":["morning"],"courseEndDate":"2027-01-01"}')"

echo "== contacts =="
check "POST contacts replace" '"contacts":\[' "$(J POST /api/contacts '{"replace":true,"contacts":[{"name":"Maya","relation":"daughter","phone":null},{"name":"Arjun","relation":"son","phone":null},{"name":"Priya","relation":"granddaughter","phone":null}]}')"

echo "== memory =="
check "POST memory" '"memory_set"\|"ok":true' "$(J POST /api/memory '{"key":"user_name","value":"Test Uncle"}')"
check "GET memory" '"user_name"' "$(J GET /api/memory)"

echo "== verification state machine over HTTP =="
check "start (schedule present)" '"state":"ASK_FOR_BOTTLE"' "$(J POST /api/verification '{"action":"start"}')"
check "bottle_shown -> CAPTURE_LABEL" '"state":"CAPTURE_LABEL"' "$(J POST /api/verification '{"action":"bottle_shown"}')"
check "frames_captured -> PARSE_LABEL" '"state":"PARSE_LABEL"' "$(J POST /api/verification '{"action":"frames_captured"}')"
check "parse_failed -> NEED_BETTER_PHOTO" '"state":"NEED_BETTER_PHOTO"' "$(J POST /api/verification '{"action":"parse_failed","reason":"blurry"}')"
check "second parse_failed -> CLOSED + abort notify" 'verification_aborted' "$(J POST /api/verification '{"action":"parse_failed","reason":"still blurry"}')"
# restart for the wrong-drug case
J POST /api/verification '{"action":"reset"}' >/dev/null
J POST /api/verification '{"action":"start"}' >/dev/null
J POST /api/verification '{"action":"bottle_shown"}' >/dev/null
J POST /api/verification '{"action":"frames_captured"}' >/dev/null
check "match: WRONG_DRUG via HTTP" '"decision":"WRONG_DRUG"' "$(J POST /api/verification '{"action":"label_parsed","label":{"drug_name":"Atorvastatin","strength_text":"10 mg","expiry_date":"2027-01-01","multiple_bottles":false,"bottle_visible":true,"image_quality":"good"}}' )"
J POST /api/verification '{"action":"start","doseWindow":"evening"}' >/dev/null
J POST /api/verification '{"action":"bottle_shown"}' >/dev/null
J POST /api/verification '{"action":"frames_captured"}' >/dev/null
check "evening bottle vs morning-only med -> CONFIRM gate" '"decision":"WRONG_TIME"' "$(J POST /api/verification '{"action":"label_parsed","label":{"drug_name":"Telma 40","strength_text":"40 mg","expiry_date":"2027-01-01","multiple_bottles":false,"bottle_visible":true,"image_quality":"good"}}')"
check "user_confirmed false -> dose_skipped" 'dose_skipped' "$(J POST /api/verification '{"action":"user_confirmed","confirmed":false}')"
check "GET verification state" '"session":{' "$(J GET /api/verification)"

echo "== notifications =="
check "fall_alert fanout (simulated, 3 contacts)" '"simulated":true' "$(J POST /api/notify '{"type":"fall_alert","title":"FALL DETECTED","message":"test fall","severity":"critical","fanout":true,"voice":true}')"
check "low_battery notify" '"low_battery"' "$(J POST /api/notify '{"type":"low_battery","message":"battery at 15% (simulated)"}')"
check "GET alerts" '"alerts":\[' "$(J GET /api/notify)"

echo "== events =="
check "POST language event" '"language"' "$(J POST /api/events '{"source":"language","type":"turn_language","message":"user turn language detected: Hinglish (Latin script)"}')"
check "GET events" '"events":\[' "$(J GET '/api/events?limit=50')"
check "DELETE events (clear session)" '"cleared":true' "$(J DELETE /api/events)"

echo "== optional integrations (absent keys => graceful degradation) =="
check "transit without key -> live:false" '"live":false' "$(J POST /api/transit '{"query":"580 bus from MG Road"}')"
check "session without key -> explicit error, never a token" 'GEMINI_API_KEY' "$(J GET /api/session)"
check "parse-label without key -> graceful error" 'GEMINI_API_KEY' "$(J POST /api/parse-label '{"frames":["/9j/4AAQSkZJRg=="]}')"
check "directions via OSM fallback (real route)" '"source":"osm' "$(J POST /api/directions '{"destination":"India Gate, New Delhi","origin":{"lat":28.6139,"lng":77.2090}}')"

echo
echo "RESULT: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
