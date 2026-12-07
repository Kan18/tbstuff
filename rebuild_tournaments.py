#!/usr/bin/env python3
"""Rebuild the static tournament-site data from the main data exports.

By default this copies the current database from ~/tbc_scraping/tbc_main_data,
reads prediction and rating exports from ~/tbpredictions, and updates:

  tournaments/data.js
  tournaments/predictions.js
  tournaments/ratings.js

Predictions and ratings are imported directly from CSV exports. Roblox CDN
avatar URLs are refreshed on every rebuild unless --no-fetch-avatars is passed
because those URLs expire.
"""

import argparse
import csv
import json
import re
import shutil
import sqlite3
import sys
import time
import urllib.parse
import urllib.request
from collections import defaultdict
from datetime import date
from pathlib import Path


ROOT = Path(__file__).resolve().parent
SITE = ROOT / "tournaments"
TYPE_CODES = {
    "single elimination": "SE",
    "double elimination": "DE",
    "round robin": "RR",
}
STATE_CODES = {"complete": 0, "open": 1, "pending": 2}


def parse_args():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--database",
        type=Path,
        default=Path.home() / "tbc_scraping" / "tbc_main_data" / "main_tournaments.sqlite",
        help="current main_tournaments.sqlite export",
    )
    parser.add_argument(
        "--model-source",
        type=Path,
        default=Path.home() / "tbpredictions",
        help="folder containing prediction and rating CSV exports",
    )
    parser.add_argument(
        "--no-fetch-avatars",
        action="store_true",
        help="preserve cached avatar URLs instead of requesting fresh ones",
    )
    return parser.parse_args()


def read_js(path, prefix):
    if not path.exists():
        return None
    text = path.read_text(encoding="utf-8").strip()
    if not text.startswith(prefix) or not text.endswith(";"):
        raise ValueError(f"{path} is not a valid {prefix} payload")
    return json.loads(text[len(prefix) : -1])


def write_js(path, prefix, value):
    path.write_text(
        prefix + json.dumps(value, ensure_ascii=False, separators=(",", ":")) + ";\n",
        encoding="utf-8",
    )


def normalize(value):
    return (value or "").strip().lower()


def unresolved_player_route(identity):
    name = identity.removeprefix("unresolved:")
    slug = re.sub(r"[^a-z0-9]+", "-", name).strip("-")
    if not slug:
        raise ValueError(f"Cannot build a player route for {identity!r}")
    return "unresolved-" + slug


def is_avatar_headshot_url(image_url):
    """Reject Roblox's unavailable and moderated-image placeholder URLs."""
    return bool(image_url and "/AvatarHeadshot/" in image_url)


def fetch_avatars(user_ids, avatars):
    """Resolve current CDN URLs in API-sized batches and retry pending images."""
    requested_count = len(user_ids)
    remaining = list(dict.fromkeys(user_ids))
    for attempt in range(1, 4):
        retry_ids = []
        for start in range(0, len(remaining), 100):
            batch = remaining[start : start + 100]
            query = urllib.parse.urlencode(
                {
                    "userIds": ",".join(str(user_id) for user_id in batch),
                    "size": "48x48",
                    "format": "Png",
                    "isCircular": "true",
                }
            )
            request = urllib.request.Request(
                "https://thumbnails.roblox.com/v1/users/avatar-headshot?" + query,
                headers={"User-Agent": "TBC-Stats-Static-Exporter/1.0"},
            )
            try:
                with urllib.request.urlopen(request, timeout=30) as response:
                    payload = json.load(response)
            except Exception as error:
                print(f"WARNING: avatar batch failed: {error}", file=sys.stderr)
                retry_ids.extend(batch)
                continue

            returned = {
                int(item["targetId"]): item
                for item in payload.get("data", [])
            }
            for user_id in batch:
                item = returned.get(user_id)
                image_url = item.get("imageUrl") if item else None
                state = item.get("state") if item else None
                if state == "Completed" and is_avatar_headshot_url(image_url):
                    avatars[user_id] = image_url
                elif state != "Blocked":
                    retry_ids.append(user_id)
            resolved_count = requested_count - len(retry_ids) - (
                len(remaining) - min(start + 100, len(remaining))
            )
            print(f"Resolved avatars {resolved_count}/{requested_count}")

        remaining = retry_ids
        if not remaining:
            break
        if attempt < 3:
            print(f"Retrying {len(remaining)} avatars (attempt {attempt + 1}/3)")
            time.sleep(1)

    if remaining:
        print(
            f"WARNING: {len(remaining)} avatars had no new image after 3 attempts;"
            " preserving any cached images",
            file=sys.stderr,
        )


def grouped(rows):
    result = {}
    for row in rows:
        result.setdefault(row["tournament_url"], []).append(row)
    return result


def levenshtein_distance(a, b):
    if len(a) < len(b):
        a, b = b, a
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i]
        for j, cb in enumerate(b, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca != cb)))
        prev = cur
    return prev[-1]


def is_current_username_typo(matched_candidate, current_username, manual_json):
    if not manual_json:
        return False
    data = json.loads(manual_json)
    corrected = (data.get("corrected_alias") or "").strip().lower()
    cur_l = current_username.lower()
    if corrected != cur_l:
        return False
    mc_l = matched_candidate.lower()
    if mc_l == cur_l:
        return True
    reason = (data.get("reason") or "").lower()
    if any(
        w in reason
        for w in (
            "banned",
            "original account",
            "alternate account",
            "replacement",
            "username-history",
            "historical username",
            "previous username",
            "alias:",
        )
    ) and not any(
        w in reason
        for w in ("typo", "omission", "insertion", "transposed", "capital i", "capital-i", "lowercase-l")
    ):
        return False
    if mc_l in cur_l or cur_l in mc_l:
        return True
    dist = levenshtein_distance(mc_l, cur_l)
    return dist <= 2 and min(len(mc_l), len(cur_l)) >= 5


def preferred_tournament_usernames(db):
    """Map roblox_user_id -> most recent tournament username when the user never
    played under their current Roblox username."""
    rows = db.execute(
        """
        SELECT pm.roblox_user_id, ru.username AS current_username,
               pm.raw_name, pm.matched_candidate, pm.candidate_source,
               pm.manual_correction_json
        FROM participant_members pm
        JOIN roblox_users ru ON ru.id = pm.roblox_user_id
        JOIN tournaments t ON t.url = pm.tournament_url
        WHERE pm.is_resolved = 1 AND pm.roblox_user_id IS NOT NULL
        ORDER BY pm.roblox_user_id, t.created_on_iso,
                 t.tournament_group_id, t.tournament_group_order
        """
    ).fetchall()

    by_uid = defaultdict(list)
    for row in rows:
        by_uid[row["roblox_user_id"]].append(row)

    preferred = {}
    for uid, entries in by_uid.items():
        current = entries[0]["current_username"]
        cur_l = current.lower()
        played_as_current = False
        clean_candidates = []
        for entry in entries:
            mc = (entry["matched_candidate"] or "").strip()
            raw = (entry["raw_name"] or "").strip()
            src = entry["candidate_source"] or ""
            if mc.lower() == cur_l:
                played_as_current = True
                break
            if src == "manual_raw_member_correction":
                tokens = [tok.strip() for tok in re.split(r"[/|\\()\s]+", raw) if tok.strip()]
                if any(tok.lower() == cur_l for tok in tokens):
                    played_as_current = True
                    break
            if is_current_username_typo(mc, current, entry["manual_correction_json"]):
                played_as_current = True
                break
            if re.fullmatch(r"[A-Za-z0-9_]{3,20}", mc):
                clean_candidates.append(mc)
        if played_as_current or not clean_candidates:
            continue
        latest_mc = clean_candidates[-1]
        same_lower = [c for c in clean_candidates if c.lower() == latest_mc.lower()]
        best_case = next(
            (c for c in reversed(same_lower) if any(ch.isupper() for ch in c)),
            latest_mc,
        )
        if best_case.lower() != cur_l:
            preferred[uid] = best_case
    return preferred


def rebuild_data(database_path, fetch_avatar_images):
    old_data = read_js(SITE / "data.js", "window.TBC_DATA=") or {"players": []}
    avatars = {
        player[0]: player[3]
        for player in old_data.get("players", [])
        if (
            isinstance(player[0], int)
            and len(player) > 3
            and is_avatar_headshot_url(player[3])
        )
    }

    db = sqlite3.connect(database_path)
    db.row_factory = sqlite3.Row

    groups = db.execute(
        "SELECT group_id, group_title, date_span, document_links_json"
        " FROM tournament_groups ORDER BY group_id"
    ).fetchall()
    group_index = {group["group_id"]: index for index, group in enumerate(groups)}

    unresolved_rows = db.execute(
        """
        SELECT raw_name FROM participant_members
        WHERE is_resolved = 0
          AND COALESCE(candidate_source, '') <> 'manual_ignore_raw_member'
        GROUP BY LOWER(TRIM(raw_name))
        ORDER BY LOWER(TRIM(raw_name))
        """
    ).fetchall()
    unresolved = {
        normalize(row["raw_name"]): (
            "unresolved:" + normalize(row["raw_name"]),
            row["raw_name"],
        )
        for row in unresolved_rows
    }

    users = db.execute(
        "SELECT id, username, display_name FROM roblox_users ORDER BY id"
    ).fetchall()
    preferred_names = preferred_tournament_usernames(db)
    avatar_ids = [user["id"] for user in users]
    if fetch_avatar_images and avatar_ids:
        fetch_avatars(avatar_ids, avatars)

    players = []
    for user in users:
        uid = user["id"]
        current_username = user["username"]
        shown_username = preferred_names.get(uid, current_username)
        display_name = user["display_name"] if user["display_name"] != shown_username else None
        entry = [
            uid,
            shown_username,
            display_name,
            avatars.get(uid),
            str(uid),
        ]
        if shown_username != current_username:
            entry.append(current_username)
        players.append(entry)
    players.extend(
        [key, name, None, None, unresolved_player_route(key)]
        for key, name in unresolved.values()
    )
    player_routes = [player[4] for player in players]
    if len(player_routes) != len(set(player_routes)):
        raise ValueError("Player profile routes are not unique")

    parts_by_url = grouped(
        db.execute(
            "SELECT * FROM participants ORDER BY tournament_url,"
            " (seed IS NULL), seed, challonge_participant_id"
        ).fetchall()
    )
    members_by_url = grouped(
        db.execute(
            "SELECT * FROM participant_members ORDER BY tournament_url,"
            " challonge_participant_id, member_index"
        ).fetchall()
    )
    matches_by_url = grouped(
        db.execute("SELECT * FROM matches ORDER BY tournament_url, identifier").fetchall()
    )
    videos_by_url = grouped(
        db.execute(
            """
            SELECT v.*, m.identifier AS match_identifier,
                   m.match_row_id
            FROM match_pov_videos v
            JOIN matches m
              ON m.tournament_url = v.tournament_url
             AND m.match_id = v.match_id
            ORDER BY v.tournament_url, m.identifier, v.side, v.video_index
            """
        ).fetchall()
    )
    winners_by_url = grouped(
        db.execute(
            "SELECT * FROM tournament_winners ORDER BY tournament_url, winner_index"
        ).fetchall()
    )
    overrides = {
        row["tournament_url"]: row
        for row in db.execute("SELECT * FROM tournament_result_overrides")
    }
    override_entries = grouped(
        db.execute(
            "SELECT * FROM tournament_result_override_entries"
            " ORDER BY tournament_url, entry_kind, entry_index"
        ).fetchall()
    )

    tournaments = []
    url_to_slug = {}
    unresolved_occurrences = 0
    ignored_occurrences = 0
    tournament_rows = db.execute(
        "SELECT * FROM tournaments ORDER BY created_on_iso,"
        " tournament_group_id, tournament_group_order"
    ).fetchall()
    for tournament in tournament_rows:
        url = tournament["url"]
        url_to_slug[url.rstrip("/")] = tournament["readable_id"]
        identities_by_participant = {}
        raw_by_participant = {}
        for member in members_by_url.get(url, []):
            if member["is_resolved"] and member["roblox_user_id"] is not None:
                identity = member["roblox_user_id"]
            else:
                item = unresolved.get(normalize(member["raw_name"]))
                if item and member["candidate_source"] != "manual_ignore_raw_member":
                    identity = item[0]
                    unresolved_occurrences += 1
                else:
                    identity = member["raw_name"] or "?"
                    ignored_occurrences += 1
            participant_id = member["challonge_participant_id"]
            identities_by_participant.setdefault(participant_id, []).append(identity)
            link_identity = (
                identity
                if isinstance(identity, int) or str(identity).startswith("unresolved:")
                else None
            )
            raw_by_participant.setdefault(participant_id, []).append(
                [member["raw_name"] or "?", link_identity]
            )

        source_parts = parts_by_url.get(url, [])
        participant_to_local = {
            part["challonge_participant_id"]: index
            for index, part in enumerate(source_parts)
        }

        def local(participant_id):
            if participant_id is None:
                return -1
            if participant_id not in participant_to_local:
                raise ValueError(f"{url}: unknown participant ID {participant_id}")
            return participant_to_local[participant_id]

        parts = [
            [
                part["seed"],
                part["display_name"],
                identities_by_participant.get(part["challonge_participant_id"], []),
                raw_by_participant.get(part["challonge_participant_id"], []),
            ]
            for part in source_parts
        ]
        source_matches = matches_by_url.get(url, [])
        match_identifier_by_id = {
            match["match_id"]: match["identifier"] for match in source_matches
        }
        matches = []
        for match in source_matches:
            scores = json.loads(match["scores_json"]) if match["scores_json"] else []
            matches.append(
                [
                    match["identifier"],
                    match["round"],
                    local(match["player1_participant_id"]),
                    local(match["player2_participant_id"]),
                    local(match["winner_participant_id"]),
                    scores[0] if scores else None,
                    scores[1] if len(scores) > 1 else None,
                    match["player1_prereq_identifier"],
                    match["player2_prereq_identifier"],
                    STATE_CODES.get(match["state"], 0),
                    match["match_row_id"],
                    int(bool(match["is_group_match"])),
                    match["group_name"],
                ]
            )

        videos = {}
        for video in videos_by_url.get(url, []):
            match_videos = videos.setdefault(str(video["match_row_id"]), [[], []])
            side = {"player1": 0, "player2": 1}.get(video["side"])
            if side is None:
                raise ValueError(f"{url}: unknown video side {video['side']!r}")
            item = [video["video_url"]]
            if video["video_note"]:
                item.append(video["video_note"])
            match_videos[side].append(item)

        override = None
        if url in overrides:
            source_override = overrides[url]
            override = {
                "type": source_override["override_type"],
                "reason": source_override["reason"],
                "terminal": match_identifier_by_id.get(source_override["terminal_match_id"]),
                "entries": [
                    [
                        entry["entry_kind"],
                        entry["entry"],
                        entry["record"],
                        local(entry["challonge_participant_id"]),
                    ]
                    for entry in override_entries.get(url, [])
                ],
            }

        tournament_data = {
            "slug": tournament["readable_id"],
            "cs": tournament["challonge_slug"],
            "url": url,
            "title": tournament["title"],
            "date": tournament["created_on_iso"],
            "g": group_index[tournament["tournament_group_id"]],
            "go": tournament["tournament_group_order"],
            "bk": tournament["bracket_kind"],
            "v": tournament["tbc_version"],
            "s": tournament["session"],
            "ts": tournament["team_size_category"],
            "type": TYPE_CODES.get(
                tournament["module_tournament_type"],
                tournament["module_tournament_type"] or "?",
            ),
            "ws": tournament["winner_source"],
            "parts": parts,
            "matches": matches,
            "winners": [
                local(winner["challonge_participant_id"])
                for winner in winners_by_url.get(url, [])
            ],
            "override": override,
        }
        if videos:
            tournament_data["videos"] = videos
        tournaments.append(tournament_data)

    payload = {
        "generated": date.today().isoformat(),
        "groups": [
            [
                group["group_id"],
                group["group_title"],
                group["date_span"],
                json.loads(group["document_links_json"]),
            ]
            for group in groups
        ],
        "players": players,
        "tournaments": tournaments,
    }
    write_js(SITE / "data.js", "window.TBC_DATA=", payload)
    db.close()
    return {
        "url_to_slug": url_to_slug,
        "groups": len(groups),
        "tournaments": len(tournaments),
        "players": len(players),
        "resolved_players": len(users),
        "unresolved_players": len(unresolved),
        "unresolved_ids": {item[0] for item in unresolved.values()},
        "unresolved_occurrences": unresolved_occurrences,
        "ignored_occurrences": ignored_occurrences,
        "matches": sum(len(tournament["matches"]) for tournament in tournaments),
        "entries": sum(len(tournament["parts"]) for tournament in tournaments),
        "videos": sum(
            len(side)
            for tournament in tournaments
            for match in tournament.get("videos", {}).values()
            for side in match
        ),
    }


def rebuild_predictions(csv_path, url_to_slug):
    predictions = {}
    row_count = 0
    with csv_path.open(newline="", encoding="utf-8") as handle:
        for row in csv.DictReader(handle):
            probability = row["recommended_player1_win_probability"]
            if not probability:
                continue
            url = row["tournament_url"].rstrip("/")
            if url not in url_to_slug:
                raise ValueError(f"Prediction references unknown tournament: {url}")
            slug = url_to_slug[url]
            match_id = int(row["match_row_id"])
            if match_id < 0:
                raise ValueError(f"Prediction has a negative match ID: {match_id}")
            tournament_predictions = predictions.setdefault(slug, [])
            if match_id >= len(tournament_predictions):
                tournament_predictions.extend(
                    [None] * (match_id + 1 - len(tournament_predictions))
                )
            tournament_predictions[match_id] = round(float(probability) * 10000)
            row_count += 1
    write_js(
        SITE / "predictions.js",
        "window.TBC_MATCH_PREDICTIONS=",
        {
            "source": csv_path.name,
            "probability": "recommended",
            "matches": predictions,
        },
    )
    return {"prediction_tournaments": len(predictions), "predictions": row_count}


def rebuild_ratings(csv_path, site_player_ids, site_unresolved_ids):
    snapshots = {}
    series = defaultdict(list)
    rating_unresolved = set()
    row_count = 0
    with csv_path.open(newline="", encoding="utf-8") as handle:
        for row in csv.DictReader(handle):
            row_count += 1
            snapshot = int(row["snapshot_index"]) - 1
            snapshots.setdefault(
                snapshot,
                [row["tournament_group_id"], row["event_date"], row["event_key"]],
            )
            if row["identity_status"] == "resolved":
                identity = int(row["roblox_user_id"])
            else:
                identity = row["player_key"]
                rating_unresolved.add(identity)
            if identity not in site_player_ids:
                raise ValueError(f"Rating references unknown player identity: {identity}")
            series[identity].append((snapshot, int(row["wide_elo_rating"])))

    unknown_unresolved = rating_unresolved - site_unresolved_ids
    if unknown_unresolved:
        raise ValueError(f"Ratings contain unknown unresolved identities: {unknown_unresolved}")
    unrated_unresolved = site_unresolved_ids - rating_unresolved
    if unrated_unresolved:
        print(
            f"NOTE: {len(unrated_unresolved)} unresolved players do not yet have ratings.",
            file=sys.stderr,
        )
    if sorted(snapshots) != list(range(len(snapshots))):
        raise ValueError("Rating snapshots are not contiguous")

    players = []
    for identity in sorted(series, key=lambda value: (isinstance(value, str), str(value))):
        values = series[identity]
        start = values[0][0]
        if [index for index, _ in values] != list(range(start, start + len(values))):
            raise ValueError(f"Rating history is not contiguous for {identity}")
        ratings = [rating for _, rating in values]
        players.append(
            [
                identity,
                start,
                ratings[0],
                *[
                    current - previous
                    for previous, current in zip(ratings, ratings[1:])
                ],
            ]
        )

    write_js(
        SITE / "ratings.js",
        "window.TBC_RATING_HISTORY=",
        {
            "source": csv_path.name,
            "rating": "wide_elo_rating",
            "encoding": "delta",
            "snapshots": [snapshots[index] for index in range(len(snapshots))],
            "players": players,
        },
    )
    return {
        "rating_snapshots": len(snapshots),
        "rating_players": len(players),
        "rating_rows": row_count,
    }


def main():
    args = parse_args()
    database_source = args.database.expanduser().resolve()
    model_source = args.model_source.expanduser().resolve()
    predictions_csv = model_source / "all_match_win_predictions.csv"
    ratings_csv = model_source / "historical_player_leaderboards_wide_elo.csv"
    required = [database_source, predictions_csv, ratings_csv]
    missing = [str(path) for path in required if not path.exists()]
    if missing:
        raise FileNotFoundError("Missing source files:\n" + "\n".join(missing))

    database = ROOT / "main_tournaments.sqlite"
    if database_source != database.resolve():
        shutil.copy2(database_source, database)

    summary = rebuild_data(
        database,
        fetch_avatar_images=not args.no_fetch_avatars,
    )
    summary.update(rebuild_predictions(predictions_csv, summary.pop("url_to_slug")))
    unresolved_ids = summary.pop("unresolved_ids")
    player_data = read_js(SITE / "data.js", "window.TBC_DATA=")
    player_ids = {player[0] for player in player_data["players"]}
    summary.update(rebuild_ratings(ratings_csv, player_ids, unresolved_ids))

    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
