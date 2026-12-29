#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = __dirname;
const SOURCE = path.join(ROOT, 'tournaments');
const OUTPUT = path.resolve(ROOT, process.argv[2] || '_site');
const TOURNAMENT_OUTPUT = path.join(OUTPUT, 'tournaments');
const SITE_ROOT = '/tbstuff/tournaments/';
const SITE_URL = 'https://kan18.github.io' + SITE_ROOT;
const VERIFICATION = 'CNpWqxAAkmswUKkLBD4EyCJyF_xivjd2ne_-my1stWY';

if (OUTPUT === ROOT || !OUTPUT.startsWith(ROOT + path.sep)) {
  throw new Error('The output directory must be a child of the repository root.');
}

global.window = global;
require(path.join(SOURCE, 'data.js'));
require(path.join(SOURCE, 'compute.js'));
require(path.join(SOURCE, 'ratings.js'));
const TBC = global.TBC;
const RATING_HISTORY = global.TBC_RATING_HISTORY;

const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (character) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[character]));

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function fmtDate(iso) {
  if (!iso) return '';
  const [year, month, day] = iso.split('-').map(Number);
  return `${MONTHS[month - 1]} ${day}, ${year}`;
}

function fmtSpan(span) {
  if (!span) return '';
  const [start, end] = span.split('..');
  if (!end || start === end) return fmtDate(start);
  const [startYear, startMonth, startDay] = start.split('-').map(Number);
  const [endYear, endMonth, endDay] = end.split('-').map(Number);
  if (startYear === endYear) {
    return `${MONTHS[startMonth - 1]} ${startDay} – ${MONTHS[endMonth - 1]} ${endDay}, ${startYear}`;
  }
  return `${fmtDate(start)} – ${fmtDate(end)}`;
}

const VERSION_LABEL = { tbc1: 'TBC1', tbc2: 'TBC2' };
const BRACKET_LABEL = { 'hunts-bracket': 'Huntsman bracket', 'non-hunts-bracket': '', combined: '' };

function bracketLabel(tournament) {
  const bits = [];
  if (tournament.session !== 'unknown') bits.push(`Session ${tournament.session}`);
  if (BRACKET_LABEL[tournament.bracketKind]) bits.push(BRACKET_LABEL[tournament.bracketKind]);
  if (tournament.teamSize !== 'unknown') bits.push(tournament.teamSize);
  if (tournament.type !== 'SE') bits.push(tournament.type);
  return bits.join(' · ') || tournament.type;
}

function tournamentHref(tournament) {
  return `${SITE_ROOT}t/${encodeURIComponent(tournament.slug)}/`;
}

function playerHref(uid) {
  const player = TBC.players.get(uid);
  return `${SITE_ROOT}p/${encodeURIComponent(player.route)}/`;
}

function playerLink(uid, label) {
  const player = TBC.players.get(uid);
  if (!player) return esc(label || uid);
  return `<a href="${playerHref(uid)}">${esc(label || player.username)}</a>`;
}

function entryHtml(part) {
  if (part.rawMembers?.length) {
    return part.rawMembers.map(([name, uid]) => {
      if (uid != null && TBC.players.has(uid)) return playerLink(uid, name || TBC.players.get(uid).username);
      return `<span class="unres">${esc(name || '?')}</span>`;
    }).join(' <span class="mut">&amp;</span> ');
  }
  return esc(part.name);
}

function wlHtml(wins, losses) {
  return `<span class="wl nowrap"><span class="w">${wins.toLocaleString('en-US')}</span>` +
    `<span class="mut">–</span><span class="l">${losses.toLocaleString('en-US')}</span></span>`;
}

function resultBadge(tournament, part) {
  const label = TBC.placementLabel(tournament, part);
  if (part.isWinner) return '<span class="badge b-win">🏆 Winner</span>';
  if (label === 'Finalist' || label === 'Runner-up') return `<span class="badge b-2">${esc(label)}</span>`;
  return `<span class="badge">${esc(label)}</span>`;
}

function statTile(label, value, note, gold = false) {
  return `<div class="tile${gold ? ' gold' : ''}"><div class="t-label">${esc(label)}</div>` +
    `<div class="t-value">${value}</div>${note ? `<div class="t-note">${note}</div>` : ''}</div>`;
}

function scoreText(value) {
  if (value == null) return '–';
  if (value === -1) return 'FF';
  return Math.abs(value) > 50 ? '–' : String(value);
}

const ARCHIVE_YEARS = [...new Set(TBC.groups.map((group) => group.year))].sort((a, b) => b - a);
const LATEST_SNAPSHOT_INDEX = RATING_HISTORY.snapshots.length - 1;
const LATEST_SNAPSHOT_DATE = RATING_HISTORY.snapshots[LATEST_SNAPSHOT_INDEX]?.[1] || '';
const LATEST_TOURNAMENT_DATE = TBC.tournaments.reduce((latest, t) => (t.date > latest ? t.date : latest), '');
const ONE_V_ONE_AGG = TBC.aggregatesFor('all', '1v1');

const YEAR_END_SNAPSHOT = new Map();
RATING_HISTORY.snapshots.forEach((snapshot, index) => {
  const year = Number(snapshot[1].slice(0, 4));
  YEAR_END_SNAPSHOT.set(year, index);
});

function buildRatings() {
  const ratings = new Map();
  const series = new Map();
  for (const row of RATING_HISTORY.players) {
    const [uid, start, initial, ...deltas] = row;
    const values = [initial];
    let current = initial;
    let peak = initial;
    let peakSnapshot = start;
    for (const [index, delta] of deltas.entries()) {
      current += delta;
      values.push(current);
      if (current > peak) {
        peak = current;
        peakSnapshot = start + index + 1;
      }
    }
    ratings.set(uid, {
      uid,
      start,
      current,
      currentSnapshot: start + deltas.length,
      peak,
      peakSnapshot,
    });
    series.set(uid, { start, values });
  }
  return { ratings, series };
}

const { ratings: RATINGS, series: RATING_SERIES } = buildRatings();

function ratingDate(snapshotIndex) {
  return fmtDate(RATING_HISTORY.snapshots[snapshotIndex]?.[1]);
}

function ratingAtSnapshot(uid, snapshotIndex) {
  const entry = RATING_SERIES.get(uid);
  if (!entry) return null;
  const offset = snapshotIndex - entry.start;
  if (offset < 0 || offset >= entry.values.length) return null;
  return entry.values[offset];
}

function playerYearlyRatings(uid) {
  const entry = RATING_SERIES.get(uid);
  if (!entry) return [];
  const byYear = new Map();
  for (let offset = 0; offset < entry.values.length; offset++) {
    const snapshotIndex = entry.start + offset;
    const snapshot = RATING_HISTORY.snapshots[snapshotIndex];
    if (!snapshot) continue;
    const year = Number(snapshot[1].slice(0, 4));
    const value = entry.values[offset];
    const current = byYear.get(year);
    if (!current) {
      byYear.set(year, {
        year,
        endRating: value,
        endDate: snapshot[1],
        peakRating: value,
        peakDate: snapshot[1],
      });
    } else {
      current.endRating = value;
      current.endDate = snapshot[1];
      if (value > current.peakRating) {
        current.peakRating = value;
        current.peakDate = snapshot[1];
      }
    }
  }
  return [...byYear.values()].sort((a, b) => b.year - a.year);
}

const ALL_PLAYERS_SORTED = [...TBC.agg.values()].sort((left, right) =>
  TBC.comparePlayersDefault(left, right, ONE_V_ONE_AGG)
);

const CURRENT_RATINGS_SORTED = [...RATINGS.values()]
  .filter((entry) => TBC.players.has(entry.uid))
  .sort((left, right) => {
    if (right.current !== left.current) return right.current - left.current;
    const leftAgg = TBC.agg.get(left.uid);
    const rightAgg = TBC.agg.get(right.uid);
    return (rightAgg?.mw || 0) - (leftAgg?.mw || 0) ||
      TBC.players.get(left.uid).username.localeCompare(TBC.players.get(right.uid).username, undefined, { sensitivity: 'base' });
  });

const PEAK_RATINGS_SORTED = [...RATINGS.values()]
  .filter((entry) => TBC.players.has(entry.uid))
  .sort((left, right) => {
    if (right.peak !== left.peak) return right.peak - left.peak;
    if (right.current !== left.current) return right.current - left.current;
    return left.peakSnapshot - right.peakSnapshot ||
      TBC.players.get(left.uid).username.localeCompare(TBC.players.get(right.uid).username, undefined, { sensitivity: 'base' });
  });

function matchRoundLabel(tournament, match) {
  if (!match.isGroup) return TBC.roundName(tournament, match.round);
  return `${match.groupName ? `${match.groupName} · ` : ''}Round ${match.round}`;
}

function perspectiveScore(match, participantIndex) {
  if (match.st !== 0 || match.w < 0) return '–';
  if ([match.s1, match.s2].some((value) => typeof value === 'number' && value !== -1 && Math.abs(value) > 50)) {
    return '–';
  }
  const ownScore = participantIndex === match.p1 ? match.s1 : match.s2;
  const opponentScore = participantIndex === match.p1 ? match.s2 : match.s1;
  return `${scoreText(ownScore)}–${scoreText(opponentScore)}`;
}

function rankingTabsHtml(activeTab) {
  const tabs = [
    ['current', `${SITE_ROOT}rankings/`, 'Current rating'],
    ['peak', `${SITE_ROOT}rankings/peak/`, 'Peak rating'],
    ['wins', `${SITE_ROOT}rankings/wins/`, 'All-time wins'],
    ['tbc2-wins', `${SITE_ROOT}rankings/tbc2-wins/`, 'TBC2 wins'],
  ];
  const years = ARCHIVE_YEARS.map((year) =>
    `<a href="${SITE_ROOT}rankings/${year}/"${activeTab === String(year) ? ' class="active"' : ''}>${year}</a>`
  ).join('');
  return `<div class="tabs">${tabs.map(([key, href, label]) =>
    `<a href="${href}"${activeTab === key ? ' class="active"' : ''}>${label}</a>`
  ).join('')}</div>` +
    `<div class="year-bar"><span>By year</span>${years}</div>`;
}

function pageShell({
  active = '',
  title,
  fullTitleOverride = '',
  description,
  canonicalPath,
  content,
  robots = '',
  mainAttrs = '',
}) {
  const fullTitle = fullTitleOverride || (title === 'Tower Battles Tournament Archive'
    ? title
    : `${title} — Tower Battles Tournament Archive`);
  const canonical = 'https://kan18.github.io' + canonicalPath;
  const nav = [
    ['home', SITE_ROOT, 'Home'],
    ['rankings', SITE_ROOT + 'rankings/', 'Rankings'],
    ['events', SITE_ROOT + 'events/', 'Tournaments'],
    ['players', SITE_ROOT + 'players/', 'Players'],
    ['videos', SITE_ROOT + 'videos/', 'Videos'],
  ].map(([key, href, label]) =>
    `<a href="${href}" data-nav="${key}"${active === key ? ' class="active"' : ''}>${label}</a>`
  ).join('');

  const robotsContent = robots ? `${robots}, noimageindex` : 'noimageindex';
  const websiteLd = canonicalPath === SITE_ROOT
    ? `\n<script type="application/ld+json">${JSON.stringify({
      '@context': 'https://schema.org',
      '@type': 'WebSite',
      name: 'Tower Battles Tournament Archive',
      alternateName: ['TBC Archive', 'tbstuff'],
      url: SITE_URL,
    })}</script>`
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="google-site-verification" content="${VERIFICATION}">
<title>${esc(fullTitle)}</title>
<meta name="description" content="${esc(description)}">
<meta name="robots" content="${esc(robotsContent)}">
<link rel="canonical" href="${esc(canonical)}">
<meta property="og:site_name" content="Tower Battles Tournament Archive">
<meta property="og:title" content="${esc(fullTitle)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:type" content="website">
<meta property="og:url" content="${esc(canonical)}">
<link rel="icon" type="image/png" sizes="240x240" href="${SITE_ROOT}icon.png">
<link rel="apple-touch-icon" href="${SITE_ROOT}icon.png">${websiteLd}
<link rel="stylesheet" href="${SITE_ROOT}style.css">
<script>
(function () {
  var theme = null;
  try { theme = localStorage.getItem('tbc-theme'); } catch (error) {}
  if (theme !== 'light' && theme !== 'dark') {
    theme = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  document.documentElement.setAttribute('data-theme', theme);
})();
</script>
<noscript><style>.searchbox,.theme-btn{display:none}</style></noscript>
</head>
<body>
<header class="site-header">
  <div class="bar">
    <a class="brand" href="${SITE_ROOT}">Tower Battles Tournament Archive</a>
    <nav class="site-nav" id="site-nav">${nav}</nav>
    <div class="searchbox">
      <input id="search" type="search" placeholder="Search players &amp; tournaments…" autocomplete="off" spellcheck="false"
        role="combobox" aria-label="Search" aria-autocomplete="list" aria-controls="search-results" aria-expanded="false">
      <div class="search-results" id="search-results" role="listbox" aria-label="Search results"></div>
    </div>
    <button class="theme-btn" id="theme-btn" title="Toggle light/dark theme" aria-label="Toggle theme">◐</button>
  </div>
</header>
<main id="view"${mainAttrs ? ' ' + mainAttrs : ''}>${content}</main>
<footer class="site-footer">
  <div class="footer-inner">
    <div>This archive documents organized competitive PvP tournaments for the Roblox game Tower Battles hosted by the Tower Battles Community (TBC1 and TBC2) from October 2018 through ${esc(fmtDate(LATEST_TOURNAMENT_DATE))}.</div>
    <div>Maintained by Kan181. Thanks to KosHap, Bizkopt, HubHx, TastyAstral,
    Newcomer20062007, fiheron, mathematice, and GPT-5.6 for helping locate brackets and videos.</div>
  </div>
</footer>
<dialog class="video-modal" id="video-modal" aria-labelledby="video-modal-title">
  <div class="video-modal-head">
    <div><div class="video-modal-kicker" id="video-modal-kicker"></div><h2 id="video-modal-title">Match video</h2></div>
    <button class="video-modal-close" id="video-modal-close" type="button" aria-label="Close video">×</button>
  </div>
  <div class="video-parts" id="video-parts" hidden></div>
  <div class="video-embed" id="video-embed"></div>
  <p class="video-modal-note" id="video-modal-note" hidden></p>
  <p class="video-external"><a id="video-external" target="_blank" rel="noopener noreferrer">Open on YouTube ↗</a></p>
</dialog>
<script defer src="${SITE_ROOT}data.js"></script>
<script defer src="${SITE_ROOT}predictions.js"></script>
<script defer src="${SITE_ROOT}compute.js"></script>
<script defer src="${SITE_ROOT}app.js"></script>
</body>
</html>
`;
}

function extractYouTubeId(url) {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    let id = '';
    if (host === 'youtu.be') {
      id = parsed.pathname.split('/').filter(Boolean)[0] || '';
    } else if (host === 'youtube.com' || host.endsWith('.youtube.com')) {
      id = parsed.searchParams.get('v') || '';
      if (!id) {
        const parts = parsed.pathname.split('/').filter(Boolean);
        if (['embed', 'shorts', 'live'].includes(parts[0])) id = parts[1] || '';
      }
    }
    return /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

function recentFinalsVideosStatic(count) {
  const picks = [];
  const usedGroups = new Set();
  const groupsDesc = TBC.groupsByDate.slice().reverse();
  for (const pass of [0, 1]) {
    for (const group of groupsDesc) {
      if (picks.length >= count) break;
      if (usedGroups.has(group.idx)) continue;
      for (const tournament of group.tournaments) {
        if (picks.length >= count) break;
        if (pass === 0 && (tournament.teamSize !== '1v1' || tournament.session !== 'B')) continue;
        for (const match of tournament.matches) {
          if (picks.length >= count) break;
          const winSide = match.w === match.p1 ? 0 : match.w === match.p2 ? 1 : -1;
          const otherSide = winSide === 0 ? 1 : 0;
          const chosenSide = pass === 0
            ? (winSide >= 0 && (match.videos?.[winSide] || []).length ? winSide : -1)
            : (winSide >= 0 && (match.videos?.[winSide] || []).length ? winSide
              : (match.videos?.[otherSide] || []).length ? otherSide : -1);
          if (chosenSide < 0) continue;
          const url = match.videos[chosenSide][0]?.[0];
          const ytId = url ? extractYouTubeId(url) : null;
          if (!ytId) continue;
          if (picks.some((item) => item.tournament.ti === tournament.ti && item.match.key === match.key)) continue;
          const nameOf = (pi) => {
            const p = pi >= 0 ? tournament.parts[pi] : null;
            if (!p) return 'TBD';
            return p.uids.length ? p.uids.map((u) => TBC.players.get(u)?.username || String(u)).join(' & ') : p.name;
          };
          picks.push({
            group, tournament, match, url, ytId,
            chip: eventBracketChipLabel(group, tournament),
            matchup: `${nameOf(match.p1)} vs ${nameOf(match.p2)}`,
          });
          usedGroups.add(group.idx);
          break;
        }
        if (usedGroups.has(group.idx)) break;
      }
    }
  }
  return picks;
}

function homeEventCardHtml(group) {
  const docs = group.documents.map((url, idx) =>
    `<a href="${esc(url)}" target="_blank" rel="noopener">${group.documents.length > 1 ? `Doc ${idx + 1}` : 'Doc'} ↗</a>`
  ).join('');
  const rows = group.tournaments.map((tournament) => {
    const isTeam = tournament.teamSize !== '1v1';
    const matchCount = tournament.matches.filter((m) => m.st === 0).length || tournament.matches.length;
    const matchLabel = `${matchCount} ${matchCount === 1 ? 'match' : 'matches'}`;
    const winRecordHtml = (p) => (p.w + p.l > 0)
      ? `<span class="home-win-rec">won ${wlHtml(p.w, p.l)}</span>`
      : '';
    const runnerFor = (wi) => {
      if (tournament.type === 'RR') {
        const runners = tournament.parts.filter((p) => p.placement === 2);
        return runners.length ? { parts: runners, pi: runners[0].pi } : null;
      }
      let fi = tournament.finalMatchLoser;
      if (fi === wi) fi = tournament.finalMatchWinner;
      if (fi == null || fi < 0 || fi === wi) fi = [...tournament.finalists].find((pi) => pi !== wi);
      return (fi != null && fi >= 0) ? { parts: [tournament.parts[fi]], pi: fi } : null;
    };

    let winnerHtml = '<span class="mut small">No recorded champion</span>';
    let runnerHtml = '';
    let vidHtml = '';
    if (tournament.winners.length > 1) {
      winnerHtml = `<span class="eb-cup">🏆</span><span class="entry-text">${tournament.winners.map((wi) =>
        entryHtml(tournament.parts[wi])
      ).join(' <span class="mut">&amp;</span> ')}</span><span class="badge">Co-champions</span>`;
      vidHtml = tournament.winners.map((wi) => finalVideoLinksForPart(tournament, wi)).find(Boolean) || '';
    } else if (tournament.winners.length === 1) {
      const wi = tournament.winners[0];
      const wp = tournament.parts[wi];
      winnerHtml = `<span class="eb-cup">🏆</span><span class="entry-text">${entryHtml(wp)}</span>${winRecordHtml(wp)}`;
      const runner = runnerFor(wi);
      if (isTeam && runner) {
        runnerHtml = `<div class="eb-col eb-finalist"><span class="eb-cup">🥈</span><span class="entry-text">${runner.parts.map((p) =>
          entryHtml(p)
        ).join('<span class="mut">, </span>')}</span></div>`;
      }
      vidHtml = finalVideoLinksForPart(tournament, wi) || (runner ? finalVideoLinksForPart(tournament, runner.pi) : '');
    } else if (tournament.finalMatchWinner != null && tournament.finalMatchWinner >= 0) {
      const wi = tournament.finalMatchWinner;
      const wp = tournament.parts[wi];
      winnerHtml = `<span class="eb-cup eb-cup-text">1st</span><span class="entry-text">${entryHtml(wp)}</span>${winRecordHtml(wp)}`;
      const fi = tournament.finalMatchLoser;
      if (isTeam && fi != null && fi >= 0) {
        runnerHtml = `<div class="eb-col eb-finalist"><span class="eb-cup">🥈</span><span class="entry-text">${entryHtml(tournament.parts[fi])}</span></div>`;
      }
      vidHtml = finalVideoLinksForPart(tournament, wi) || (fi != null && fi >= 0 ? finalVideoLinksForPart(tournament, fi) : '');
    }

    if (isTeam) {
      return `<div class="home-bracket-row is-team">` +
        `<div class="home-bracket-col"><a class="chip accent" href="${tournamentHref(tournament)}">${esc(eventBracketChipLabel(group, tournament))}</a>` +
        `<span class="home-match-count">${esc(matchLabel)}</span></div>` +
        `<div class="home-team-stack"><div class="eb-col eb-winner">${winnerHtml}</div>${runnerHtml}</div>` +
        `<div class="eb-meta">${vidHtml}</div>` +
        `</div>`;
    }
    return `<div class="home-bracket-row">` +
      `<div class="eb-bracket"><a class="chip accent" href="${tournamentHref(tournament)}">${esc(eventBracketChipLabel(group, tournament))}</a></div>` +
      `<div class="home-match-count">${esc(matchLabel)}</div>` +
      `<div class="eb-col eb-winner">${winnerHtml}</div>` +
      `<div class="eb-meta">${vidHtml}</div>` +
      `</div>`;
  }).join('');
  return `<article class="event-card">` +
    `<div class="event-card-head"><h3 class="event-card-title">${esc(group.title)}</h3>` +
    `<div class="event-card-meta"><span>${esc(fmtSpan(group.span))}</span><span>·</span><span>${VERSION_LABEL[group.tournaments[0].version]}</span>${docs ? `<span>·</span>${docs}` : ''}</div></div>` +
    `<div class="event-brackets">${rows}</div>` +
    `</article>`;
}

function homeContent() {
  const recentGroups = TBC.groupsByDate.slice(-2).reverse();
  const recentRowBudget = recentGroups.reduce((sum, g) =>
    sum + g.tournaments.reduce((s, t) => s + (t.teamSize !== '1v1' ? 1.5 : 1), 0), 0);
  const topRated = CURRENT_RATINGS_SORTED.slice(0, recentRowBudget >= 7.5 ? 9 : 8);
  const featuredVideos = recentFinalsVideosStatic(2);
  const totalVideos = TBC.tournaments.reduce((sum, t) =>
    sum + t.matches.reduce((ms, m) => ms + (m.videos?.[0]?.length || 0) + (m.videos?.[1]?.length || 0), 0), 0);

  const ratedRows = topRated.map((entry, index) => {
    const record = TBC.agg.get(entry.uid);
    return `<tr><td class="rank">${index + 1}</td><td>${playerLink(entry.uid)}</td>` +
      `<td class="num"><strong>${entry.current}</strong></td>` +
      `<td class="num">${entry.peak}</td>` +
      `<td class="num">${record?.wins.length ? `🏆 ${record.wins.length}` : '–'}</td>` +
      `<td class="num">${record ? wlHtml(record.mw, record.ml) : '–'}</td></tr>`;
  }).join('');

  const yearChips = ARCHIVE_YEARS.map((year) =>
    `<a href="${SITE_ROOT}rankings/${year}/">${year}</a>`
  ).join('');

  const videoStrip = `<div class="home-videos">
    <div class="home-videos-head"><span class="home-videos-kicker">Recent finals videos</span><a href="${SITE_ROOT}videos/">All ${totalVideos} videos →</a></div>
    <div class="home-videos-grid">${featuredVideos.map((v) =>
      `<a class="video-thumb-card" href="${esc(v.url)}" target="_blank" rel="noopener">` +
      `<div class="video-thumb-media"><span class="video-thumb-img" style="background-image:url('https://i.ytimg.com/vi/${esc(v.ytId)}/mqdefault.jpg')" aria-hidden="true"></span>` +
      `<span class="video-thumb-tag">${esc(v.chip)}</span><span class="video-thumb-play" aria-hidden="true">▶</span></div>` +
      `<div class="video-thumb-body"><div class="video-thumb-title">${esc(v.group.title)}</div><div class="video-thumb-sub">${esc(v.matchup)}</div></div></a>`
    ).join('')}</div>
  </div>`;

  const recentCards = recentGroups.map(homeEventCardHtml).join('');

  return `<div class="home-top">
  <div class="home-hero">
    <h1>Tower Battles Tournament Archive</h1>
    <p class="home-lede">Brackets, results, player histories, and finals footage from Tower Battles tournaments (2018–present).</p>
    <div class="home-stats">
      <span><strong>${TBC.groups.length.toLocaleString('en-US')}</strong> tournaments</span>
      <span>·</span><span><strong>${TBC.tournaments.length.toLocaleString('en-US')}</strong> brackets</span>
      <span>·</span><span><strong>${TBC.players.size.toLocaleString('en-US')}</strong> players</span>
      <span>·</span><span><strong>${TBC.totalMatches.toLocaleString('en-US')}</strong> matches</span>
    </div>
    <div class="year-bar"><span>By year</span>${yearChips}</div>
  </div>
  ${videoStrip}
</div>
<div class="home-grid">
  <section>
    <div class="section-head">
      <h2>Latest tournaments</h2>
      <div class="section-links">
        <a href="${SITE_ROOT}events/">All ${TBC.groups.length} tournaments →</a>
      </div>
    </div>
    <div class="events-stack">${recentCards}</div>
  </section>
  <section>
    <div class="section-head">
      <h2>Top players</h2>
      <span class="mut small" id="home-ratings-date">As of ${esc(fmtDate(LATEST_SNAPSHOT_DATE))}</span>
    </div>
    <div class="card home-ratings-card" id="home-ratings-card">
      <div class="tbl-wrap"><table class="tbl">
        <thead><tr><th class="rank">#</th><th>Player</th><th class="num">Rating</th><th class="num">Peak</th><th class="num">Wins</th><th class="num">Record</th></tr></thead>
        <tbody>${ratedRows}</tbody></table></div>
      <p class="card-foot"><a href="${SITE_ROOT}rankings/">Rankings →</a><a href="${SITE_ROOT}rankings/wins/">Wins →</a><a href="${SITE_ROOT}players/">All players →</a><a href="${SITE_ROOT}compare/">Compare →</a></p>
    </div>
  </section>
</div>`;
}

function rankingsCurrentContent() {
  const rows = CURRENT_RATINGS_SORTED.slice(0, 100).map((entry, index) => {
    const record = TBC.agg.get(entry.uid);
    return `<tr><td class="rank">${index + 1}</td>` +
      `<td>${playerLink(entry.uid)}</td>` +
      `<td class="num"><strong>${entry.current}</strong></td>` +
      `<td class="num" title="Peak reached ${esc(ratingDate(entry.peakSnapshot))}">${entry.peak}</td>` +
      `<td class="num">${record?.wins.length ? `🏆 ${record.wins.length}` : '–'}</td>` +
      `<td class="num">${record ? wlHtml(record.mw, record.ml) : '–'}</td>` +
      `<td class="mut small nowrap">${record ? esc(fmtDate(record.last)) : '–'}</td></tr>`;
  }).join('');

  return `<h1>Rankings</h1>
${rankingTabsHtml('current')}
<div class="card">
  <div class="card-head"><h2>Top 100 by current estimated rating</h2><span class="mut small">As of ${esc(fmtDate(LATEST_SNAPSHOT_DATE))} · All team sizes</span></div>
  <div class="tbl-wrap"><table class="tbl">
    <thead><tr><th class="rank">#</th><th>Player</th><th class="num">Rating</th><th class="num">Peak</th><th class="num">Wins</th><th class="num">Match record</th><th>Last seen</th></tr></thead>
    <tbody>${rows}</tbody>
  </table></div>
  <p class="card-foot"><a href="${SITE_ROOT}rankings/peak/">Peak ratings →</a><a href="${SITE_ROOT}rankings/wins/">All-time wins →</a><a href="${SITE_ROOT}rankings/tbc2-wins/">TBC2 wins →</a><a href="${SITE_ROOT}players/">All ${TBC.agg.size.toLocaleString('en-US')} players →</a></p>
</div>`;
}

function rankingsPeakContent() {
  const rows = PEAK_RATINGS_SORTED.slice(0, 100).map((entry, index) => {
    const record = TBC.agg.get(entry.uid);
    return `<tr><td class="rank">${index + 1}</td>` +
      `<td>${playerLink(entry.uid)}</td>` +
      `<td class="num"><strong>${entry.peak}</strong></td>` +
      `<td class="mut small nowrap">${esc(ratingDate(entry.peakSnapshot))}</td>` +
      `<td class="num">${entry.current}</td>` +
      `<td class="num">${record?.wins.length ? `🏆 ${record.wins.length}` : '–'}</td>` +
      `<td class="num">${record ? wlHtml(record.mw, record.ml) : '–'}</td></tr>`;
  }).join('');

  return `<h1>Rankings</h1>
${rankingTabsHtml('peak')}
<div class="card">
  <div class="card-head"><h2>Top 100 by peak estimated rating</h2><span class="mut small">Through ${esc(fmtDate(LATEST_SNAPSHOT_DATE))} · All team sizes</span></div>
  <div class="tbl-wrap"><table class="tbl">
    <thead><tr><th class="rank">#</th><th>Player</th><th class="num">Peak rating</th><th>Peak reached</th><th class="num">Current</th><th class="num">Wins</th><th class="num">Match record</th></tr></thead>
    <tbody>${rows}</tbody>
  </table></div>
  <p class="card-foot"><a href="${SITE_ROOT}rankings/">Current ratings →</a><a href="${SITE_ROOT}rankings/wins/">All-time wins →</a><a href="${SITE_ROOT}rankings/tbc2-wins/">TBC2 wins →</a></p>
</div>`;
}

function rankingsWinsContent(isTbc2 = false) {
  const sourceList = isTbc2
    ? [...TBC.aggregatesFor('tbc2', 'all').values()]
      .filter((record) => record.wins.length > 0)
      .sort((a, b) => TBC.comparePlayersDefault(a, b, TBC.aggregatesFor('tbc2', '1v1')))
    : ALL_PLAYERS_SORTED;
  const shown = sourceList.slice(0, 100);
  const rows = shown.map((record, index) => {
    const rating = RATINGS.get(record.uid);
    return `<tr><td class="rank">${index + 1}</td>` +
      `<td>${playerLink(record.uid)}</td>` +
      `<td class="num"><strong>${record.wins.length ? `🏆 ${record.wins.length}` : '–'}</strong></td>` +
      `<td class="num">${record.finals ? wlHtml(record.finalWins, record.finalLosses) : '<span class="mut">–</span>'}</td>` +
      `<td class="num">${wlHtml(record.mw, record.ml)}</td>` +
      `<td class="num">${record.matches ? `${(record.winRate * 100).toFixed(1)}%` : '<span class="mut">–</span>'}</td>` +
      `<td class="num" title="${record.events} tournaments">${record.entries.length}</td>` +
      `<td class="num">${rating ? rating.current : '–'}</td></tr>`;
  }).join('');

  return `<h1>Rankings</h1>
${rankingTabsHtml(isTbc2 ? 'tbc2-wins' : 'wins')}
<div class="card">
  <div class="card-head"><h2>${isTbc2 ? `TBC2 tournament winners (${shown.length})` : 'Top 100 by tournament wins'}</h2><span class="mut small">${isTbc2 ? 'TBC2 era · Main &amp; Huntsman brackets' : 'All formats · Main &amp; Huntsman brackets'}</span></div>
  <div class="tbl-wrap"><table class="tbl">
    <thead><tr><th class="rank">#</th><th>Player</th><th class="num">Wins</th><th class="num">Finals</th><th class="num">Match record</th><th class="num">Win %</th><th class="num">Entries</th><th class="num">Rating</th></tr></thead>
    <tbody>${rows}</tbody>
  </table></div>
  <p class="card-foot"><a href="${SITE_ROOT}rankings/">Current ratings →</a><a href="${SITE_ROOT}rankings/peak/">Peak ratings →</a>${isTbc2 ? `<a href="${SITE_ROOT}rankings/wins/">All-time wins →</a>` : `<a href="${SITE_ROOT}rankings/tbc2-wins/">TBC2 wins →</a>`}<a href="${SITE_ROOT}players/">All players →</a></p>
</div>`;
}

function finalVideoLinksForPart(tournament, participantIndex) {
  if (participantIndex == null || participantIndex < 0) return '';
  const links = [];
  for (const match of tournament.matches) {
    for (const side of [0, 1]) {
      const pi = side === 0 ? match.p1 : match.p2;
      if (pi !== participantIndex) continue;
      const vids = match.videos?.[side];
      if (!vids?.length) continue;
      const name = tournament.parts[participantIndex]?.name || 'Finalist';
      links.push(
        `<a class="video-open" href="${esc(vids[0][0])}" target="_blank" rel="noopener noreferrer" ` +
        `title="Watch finals video for ${esc(name)}" aria-label="Watch finals video for ${esc(name)}">▶</a>`
      );
    }
  }
  return links.join('');
}

const BRACKET_SHORT = { 'hunts-bracket': 'HB', 'non-hunts-bracket': '', combined: '' };

function eventBracketChipLabel(group, tournament) {
  const sameTeamSize = new Set(group.tournaments.map((item) => item.teamSize)).size === 1;
  const titleHasTeamSize = tournament.teamSize !== 'unknown' &&
    group.title.toLowerCase().includes(tournament.teamSize.toLowerCase());
  const bits = [];
  if (tournament.session !== 'unknown') bits.push(`Ses ${tournament.session}`);
  if (BRACKET_SHORT[tournament.bracketKind]) bits.push(BRACKET_SHORT[tournament.bracketKind]);
  if (tournament.teamSize !== 'unknown' && !titleHasTeamSize && !sameTeamSize) bits.push(tournament.teamSize);
  if (tournament.type !== 'SE') bits.push(tournament.type);
  if (!bits.length) bits.push(tournament.teamSize !== 'unknown' ? tournament.teamSize : 'Main');
  return bits.join(' · ');
}

function eventBracketRowHtml(group, tournament) {
  let colsHtml = '';
  if (tournament.winners.length > 1) {
    colsHtml = `<div class="eb-col eb-span-2 eb-winner"><span class="eb-cup">🏆</span><span class="entry-text">${tournament.winners.map((wi) =>
      `${entryHtml(tournament.parts[wi])}${finalVideoLinksForPart(tournament, wi)}`
    ).join(' <span class="mut">&amp;</span> ')}</span><span class="badge">Co-champions</span></div>`;
  } else if (tournament.winners.length === 1) {
    const wi = tournament.winners[0];
    const winnerCol = `<div class="eb-col eb-winner"><span class="eb-cup">🏆</span><span class="entry-text">${entryHtml(tournament.parts[wi])}</span>${finalVideoLinksForPart(tournament, wi)}</div>`;
    let runnerCol = '<div class="eb-col"></div>';
    if (tournament.type === 'RR') {
      const runners = tournament.parts.filter((p) => p.placement === 2);
      if (runners.length) {
        runnerCol = `<div class="eb-col eb-finalist"><span class="eb-cup">🥈</span><span class="entry-text">${runners.map((p) =>
          `${entryHtml(p)}${finalVideoLinksForPart(tournament, p.pi)}`
        ).join('<span class="mut">, </span>')}</span></div>`;
      }
    } else {
      let finalistIdx = tournament.finalMatchLoser;
      if (finalistIdx === wi) finalistIdx = tournament.finalMatchWinner;
      if (finalistIdx == null || finalistIdx < 0 || finalistIdx === wi) {
        finalistIdx = [...tournament.finalists].find((pi) => pi !== wi);
      }
      if (finalistIdx != null && finalistIdx >= 0) {
        runnerCol = `<div class="eb-col eb-finalist"><span class="eb-cup">🥈</span><span class="entry-text">${entryHtml(tournament.parts[finalistIdx])}</span>${finalVideoLinksForPart(tournament, finalistIdx)}</div>`;
      }
    }
    colsHtml = winnerCol + runnerCol;
  } else if (tournament.finalMatchWinner != null && tournament.finalMatchWinner >= 0) {
    const first = tournament.finalMatchWinner;
    const second = tournament.finalMatchLoser;
    colsHtml = `<div class="eb-col"><span class="eb-cup eb-cup-text">1st</span><span class="entry-text">${entryHtml(tournament.parts[first])}</span>${finalVideoLinksForPart(tournament, first)}<span class="badge">No official winner</span></div>` +
      (second != null && second >= 0
        ? `<div class="eb-col eb-finalist"><span class="eb-cup">🥈</span><span class="entry-text">${entryHtml(tournament.parts[second])}</span>${finalVideoLinksForPart(tournament, second)}</div>`
        : '<div class="eb-col"></div>');
  } else {
    colsHtml = '<div class="eb-col eb-span-2 mut small">No recorded champion</div>';
  }

  return `<div class="event-bracket-row">` +
    `<div class="eb-bracket"><a class="chip accent" href="${tournamentHref(tournament)}">${esc(eventBracketChipLabel(group, tournament))}</a></div>` +
    colsHtml +
    `<div class="eb-meta"><span>${tournament.parts.length} entries</span></div>` +
    `</div>`;
}

function eventCardHtml(group) {
  const docs = group.documents.map((url, idx) =>
    `<a href="${esc(url)}" target="_blank" rel="noopener">${group.documents.length > 1 ? `Doc ${idx + 1}` : 'Doc'} ↗</a>`
  ).join('');
  return `<article class="event-card">` +
    `<div class="event-card-head"><h2 class="event-card-title">${esc(group.title)}</h2>` +
    `<div class="event-card-meta"><span>${esc(fmtSpan(group.span))}</span><span>·</span><span>${VERSION_LABEL[group.tournaments[0].version]}</span>${docs ? `<span>·</span>${docs}` : ''}</div></div>` +
    `<div class="event-brackets">${group.tournaments.map((t) => eventBracketRowHtml(group, t)).join('')}</div>` +
    `</article>`;
}

function rankingsYearContent(year) {
  const yearGroups = TBC.groupsByDate.filter((group) => group.year === year);
  const yearTournaments = TBC.tournaments.filter((tournament) => tournament.year === year);
  const yearMatches = yearTournaments.reduce((sum, t) => sum + t.matches.length, 0);
  const yearAgg = TBC.buildAggregates(yearTournaments);
  const yearOneVOne = TBC.buildAggregates(yearTournaments.filter((t) => t.teamSize === '1v1'));
  const yearWinnersSorted = [...yearAgg.values()].sort((left, right) =>
    TBC.comparePlayersDefault(left, right, yearOneVOne)
  );

  const snapshotIndex = YEAR_END_SNAPSHOT.get(year);
  const snapshotDate = snapshotIndex != null ? RATING_HISTORY.snapshots[snapshotIndex][1] : '';
  const yearRated = snapshotIndex != null
    ? [...RATINGS.keys()]
      .map((uid) => ({ uid, rating: ratingAtSnapshot(uid, snapshotIndex) }))
      .filter((item) => item.rating != null && TBC.players.has(item.uid))
      .sort((left, right) => {
        if (right.rating !== left.rating) return right.rating - left.rating;
        return (yearAgg.get(right.uid)?.mw || 0) - (yearAgg.get(left.uid)?.mw || 0) ||
          TBC.players.get(left.uid).username.localeCompare(TBC.players.get(right.uid).username, undefined, { sensitivity: 'base' });
      })
    : [];

  const ratedRows = yearRated.slice(0, 25).map((item, index) => {
    const rec = yearAgg.get(item.uid);
    return `<tr><td class="rank">${index + 1}</td><td>${playerLink(item.uid)}</td>` +
      `<td class="num"><strong>${item.rating}</strong></td>` +
      `<td class="num">${rec?.wins.length ? `🏆 ${rec.wins.length}` : '–'}</td>` +
      `<td class="num">${rec ? wlHtml(rec.mw, rec.ml) : '<span class="mut">Inactive</span>'}</td></tr>`;
  }).join('');

  const winnerRows = yearWinnersSorted.slice(0, 25).map((record, index) =>
    `<tr><td class="rank">${index + 1}</td><td>${playerLink(record.uid)}</td>` +
    `<td class="num"><strong>${record.wins.length ? `🏆 ${record.wins.length}` : '–'}</strong></td>` +
    `<td class="num">${wlHtml(record.mw, record.ml)}</td>` +
    `<td class="num">${record.entries.length}</td></tr>`
  ).join('');

  const eventCards = yearGroups.slice().reverse().map(eventCardHtml).join('');

  return `<div class="crumb"><a href="${SITE_ROOT}rankings/">Rankings</a> / ${year}</div>
<h1>${year}</h1>
${rankingTabsHtml(String(year))}
<div class="home-stats year-stats">
  <span><strong>${yearGroups.length.toLocaleString('en-US')}</strong> tournaments</span>
  <span>·</span><span><strong>${yearTournaments.length.toLocaleString('en-US')}</strong> brackets</span>
  <span>·</span><span><strong>${yearAgg.size.toLocaleString('en-US')}</strong> active players</span>
  <span>·</span><span><strong>${yearMatches.toLocaleString('en-US')}</strong> matches</span>
</div>
<div class="grid-2">
  <div class="card">
    <div class="card-head"><h2>Most ${year} tournament wins</h2><span class="mut small">Top 25 active players</span></div>
    <div class="tbl-wrap"><table class="tbl">
      <thead><tr><th class="rank">#</th><th>Player</th><th class="num">Wins</th><th class="num">Match record</th><th class="num">Entries</th></tr></thead>
      <tbody>${winnerRows}</tbody>
    </table></div>
  </div>
  <div class="card" id="year-ratings-card">
    <div class="card-head"><h2>Top 25 estimated rating (${year})</h2>${snapshotDate ? `<span class="mut small">As of ${esc(fmtDate(snapshotDate))}</span>` : ''}</div>
    <div class="tbl-wrap"><table class="tbl">
      <thead><tr><th class="rank">#</th><th>Player</th><th class="num">Rating</th><th class="num">${year} wins</th><th class="num">${year} record</th></tr></thead>
      <tbody>${ratedRows || '<tr><td colspan="5" class="mut">No rating snapshot for this year.</td></tr>'}</tbody>
    </table></div>
  </div>
</div>
<div class="section">
  <div class="section-head"><h2>All ${year} tournaments (${yearGroups.length})</h2><span class="mut small">Newest first</span></div>
  <div class="events-stack">${eventCards}</div>
</div>`;
}

function eventsContent() {
  return `<h1>Tournaments</h1>
<div class="events-stack">${TBC.groupsByDate.slice().reverse().map(eventCardHtml).join('')}</div>`;
}

function tournamentSummaryText(tournament) {
  const championNames = tournament.winners.map((index) => tournament.parts[index].name);
  const parts = [
    `${VERSION_LABEL[tournament.version]} Roblox Tower Battles competitive ${bracketLabel(tournament)} tournament held on ${fmtDate(tournament.date)} with ${tournament.parts.length} entries and ${tournament.matches.length} matches.`,
  ];
  if (championNames.length) {
    parts.push(`Champion${championNames.length > 1 ? 's' : ''}: ${championNames.join(' and ')}.`);
  } else if (tournament.override?.reason) {
    parts.push('No official champion was awarded.');
  }
  return parts.join(' ');
}

function tournamentContent(tournament) {
  const group = TBC.groups[tournament.groupIdx];
  const championNames = tournament.winners.map((index) => entryHtml(tournament.parts[index]));
  const metaBits = [
    `<span>${esc(fmtDate(tournament.date))}</span>`,
    `<span>${VERSION_LABEL[tournament.version]}</span>`,
  ];
  if (tournament.session !== 'unknown') metaBits.push(`<span>Session ${esc(tournament.session)}</span>`);
  if (tournament.bracketKind === 'hunts-bracket') metaBits.push('<span>Huntsman bracket</span>');
  if (tournament.teamSize !== 'unknown') metaBits.push(`<span>${esc(tournament.teamSize)}</span>`);
  metaBits.push(`<span>${esc(TBC.TYPE_NAMES[tournament.type] || tournament.type)}</span>`);
  metaBits.push(`<span>${tournament.parts.length} ${tournament.teamSize === '1v1' ? 'entries' : 'teams'}</span>`);
  for (const [index, url] of group.documents.entries()) {
    const label = group.documents.length > 1 ? `Doc ${index + 1} ↗` : 'Doc ↗';
    metaBits.push(`<a href="${esc(url)}" target="_blank" rel="noopener">${label}</a>`);
  }
  metaBits.push(`<a href="${esc(tournament.url)}" target="_blank" rel="noopener">Challonge ↗</a>`);

  const siblingLinks = group.tournaments.length > 1
    ? `<div class="tabs t-tabs">${group.tournaments.map((sibling) =>
      `<a href="${tournamentHref(sibling)}"${sibling === tournament ? ' class="active"' : ''}>${esc(eventBracketChipLabel(group, sibling))}</a>`
    ).join('')}</div>`
    : '';

  const champVids = [];
  for (const match of tournament.matches) {
    const winSide = match.w === match.p1 ? 0 : match.w === match.p2 ? 1 : -1;
    const sides = [0, 1].filter((s) => (match.videos?.[s] || []).length)
      .sort((a, b) => (a === winSide ? -1 : b === winSide ? 1 : a - b));
    for (const s of sides) {
      const pi = s === 0 ? match.p1 : match.p2;
      const vids = match.videos[s];
      const who = pi >= 0 ? (tournament.parts[pi].uids.length
        ? tournament.parts[pi].uids.map((u) => TBC.players.get(u)?.username || String(u)).join(' & ')
        : tournament.parts[pi].name) : 'POV';
      champVids.push(`<a class="video-watch" href="${esc(vids[0][0])}" target="_blank" rel="noopener noreferrer"><span aria-hidden="true">▶</span><span>${esc(who)} POV</span></a>`);
    }
  }

  const champion = championNames.length
    ? `<div class="champ-card"><div class="champ-main"><div class="cup">🏆</div><div><div class="c-label">Champion${championNames.length > 1 ? 's' : ''}</div>` +
      `<div class="c-names">${championNames.join(' <span class="mut">&amp;</span> ')}</div></div></div>` +
      `${champVids.length ? `<div class="champ-videos">${champVids.join('')}</div>` : ''}</div>`
    : '';

  const warning = tournament.override
    ? `<div class="callout"><div class="co-title">⚠️ Result note</div><div>${esc(tournament.override.reason || 'The recorded result was adjusted manually.')}</div></div>`
    : '';

  const entries = tournament.parts.slice()
    .sort((left, right) => left.placement - right.placement || (left.seed ?? 9999) - (right.seed ?? 9999))
    .map((part) => `<tr><td class="rank">${part.placement}${part.tied ? '<span class="mut">T</span>' : ''}</td>` +
      `<td>${entryHtml(part)}</td><td class="num">${part.seed == null ? '–' : part.seed}</td>` +
      `<td class="num">${wlHtml(part.w, part.l)}</td><td>${resultBadge(tournament, part)}</td></tr>`)
    .join('');

  const matches = tournament.matches.slice().sort((left, right) =>
    Number(left.isGroup) - Number(right.isGroup) ||
    String(left.groupName || '').localeCompare(String(right.groupName || '')) ||
    left.round - right.round || left.key - right.key
  ).map((match) => {
    const side = (participantIndex, sideIndex) => {
      if (participantIndex < 0) return '<span class="mut">—</span>';
      const links = (match.videos?.[sideIndex] || []).map(([url], index) =>
        `<a class="small" href="${esc(url)}" target="_blank" rel="noopener noreferrer">Video${match.videos[sideIndex].length > 1 ? ` ${index + 1}` : ''} ↗</a>`
      ).join(' · ');
      return `${entryHtml(tournament.parts[participantIndex])}${links ? ` <span>${links}</span>` : ''}`;
    };
    if (match.st === 0 && match.w >= 0) {
      const winSide = match.w === match.p1 ? 0 : 1;
      const loseSide = winSide === 0 ? 1 : 0;
      const losePi = winSide === 0 ? match.p2 : match.p1;
      const isForfeit = match.s1 === -1 || match.s2 === -1;
      return `<tr><td class="mut small nowrap">${esc(matchRoundLabel(tournament, match))}</td>` +
        `<td style="font-weight:600">${side(match.w, winSide)}</td>` +
        `<td>${side(losePi, loseSide)}${isForfeit ? ' <span class="badge">FF</span>' : ''}</td></tr>`;
    }
    return `<tr><td class="mut small nowrap">${esc(matchRoundLabel(tournament, match))}</td>` +
      `<td>${side(match.p1, 0)}</td><td>${side(match.p2, 1)} <span class="badge">${match.st === 1 ? 'Open' : 'Pending'}</span></td></tr>`;
  }).join('');

  const titleText = group.tournaments.length > 1 ? group.title : tournament.title;
  return `<div class="crumb"><a href="${SITE_ROOT}events/">Tournaments</a> / <a href="${SITE_ROOT}rankings/${tournament.year}/">${tournament.year}</a></div>
<h1>${esc(titleText)}</h1>
<div class="t-meta">${metaBits.join('<span>·</span>')}</div>${siblingLinks}${champion}${warning}
<div class="card section"><h2>Entries and results</h2><div class="tbl-wrap"><table class="tbl">
  <thead><tr><th class="rank">#</th><th>Entry</th><th class="num">Seed</th><th class="num">W–L</th><th>Result</th></tr></thead>
  <tbody>${entries}</tbody></table></div></div>
<div class="card section"><h2>All matches</h2><div class="tbl-wrap"><table class="tbl">
  <thead><tr><th>Round</th><th>Winner</th><th>Opponent</th></tr></thead>
  <tbody>${matches}</tbody></table></div></div>`;
}

function playerSummaryText(player, record, rating) {
  if (!record.entries.length) {
    return `${player.username} has a profile in the Roblox Tower Battles Tournament Archive with no recorded tournament entries.`;
  }
  const winPhrase = `${record.wins.length} tournament bracket ${record.wins.length === 1 ? 'win' : 'wins'}`;
  const matchPhrase = `${record.mw}–${record.ml} match record${record.matches ? ` (${((record.mw / record.matches) * 100).toFixed(1)}%)` : ''}`;
  const eventPhrase = `${record.events} ${record.events === 1 ? 'event' : 'events'} (${record.entries.length} ${record.entries.length === 1 ? 'entry' : 'entries'})`;
  const ratingPhrase = rating
    ? ` Current estimated skill rating: ${rating.current} (as of ${ratingDate(rating.currentSnapshot)}); peak rating: ${rating.peak} (${ratingDate(rating.peakSnapshot)}).`
    : '';
  return `${player.username} is a Roblox Tower Battles competitive PvP player with ${winPhrase} and a ${matchPhrase} across ${eventPhrase}.${ratingPhrase}`;
}

function playerContent(player) {
  const record = TBC.agg.get(player.id) || {
    entries: [], wins: [], finals: 0, finalWins: 0, finalLosses: 0,
    mw: 0, ml: 0, matches: 0, events: 0, first: null, last: null,
    mates: new Map(), opp: new Map(),
  };
  const rating = RATINGS.get(player.id);
  const displayName = player.display.toLowerCase() !== player.username.toLowerCase()
    ? `Display name: ${esc(player.display)} · `
    : '';
  const profile = typeof player.id === 'number'
    ? `<a href="https://www.roblox.com/users/${player.id}/profile" target="_blank" rel="noopener">Roblox profile ↗</a>`
    : 'Roblox account unresolved';
  const activity = record.entries.length
    ? `Active ${esc(fmtDate(record.first))}${record.first === record.last ? '' : ` – ${esc(fmtDate(record.last))}`}`
    : 'No recorded tournament appearances';

  const history = record.entries.slice().reverse().map((entry) => {
    const tournament = TBC.tournaments[entry.ti];
    const part = tournament.parts[entry.pi];
    return `<tr><td class="mut small nowrap">${esc(fmtDate(tournament.date))}</td>` +
      `<td><a href="${tournamentHref(tournament)}">${esc(tournament.title)}</a><div class="metric-sub">${esc(bracketLabel(tournament))}</div></td>` +
      `<td>${entryHtml(part)}</td><td class="num">${wlHtml(part.w, part.l)}</td><td>${resultBadge(tournament, part)}</td></tr>`;
  }).join('');

  const teammates = [...record.mates.entries()].map(([uid, teammate]) => ({ uid, ...teammate }))
    .sort((left, right) => right.n - left.n || right.wins - left.wins || right.w - left.w)
    .slice(0, 12);
  const teammateRows = teammates.map((teammate) =>
    `<tr><td>${playerLink(teammate.uid)}</td><td class="num">${teammate.n}</td>` +
    `<td class="num">${teammate.wins || '–'}</td><td class="num">${wlHtml(teammate.w, teammate.l)}</td></tr>`
  ).join('');

  const opponents = [...record.opp.entries()].map(([uid, opponent]) => ({
    uid, ...opponent, played: opponent.w + opponent.l,
  })).sort((left, right) => right.played - left.played || right.w - left.w)
    .slice(0, 12);
  const opponentRows = opponents.map((opponent) =>
    `<tr><td>${playerLink(opponent.uid)}</td><td class="num">${opponent.played}</td>` +
    `<td class="num">${wlHtml(opponent.w, opponent.l)}</td>` +
    `<td class="num">${opponent.played ? `${((opponent.w / opponent.played) * 100).toFixed(1)}%` : '–'}</td></tr>`
  ).join('');

  const yearlyRatings = playerYearlyRatings(player.id);
  const yearlyRatingCard = yearlyRatings.length
    ? `<div class="card section"><div class="card-head"><h2>Rating by year</h2><span class="mut small">Estimated rating</span></div><div class="tbl-wrap"><table class="tbl">` +
      `<thead><tr><th>Year</th><th class="num">Year-end</th><th>Date</th><th class="num">Peak</th><th>Date</th></tr></thead>` +
      `<tbody>${yearlyRatings.map((item) =>
        `<tr><td><a href="${SITE_ROOT}rankings/${item.year}/">${item.year}</a></td>` +
        `<td class="num"><strong>${item.endRating}</strong></td>` +
        `<td class="mut small nowrap">${esc(fmtDate(item.endDate))}</td>` +
        `<td class="num">${item.peakRating}</td>` +
        `<td class="mut small nowrap">${esc(fmtDate(item.peakDate))}</td></tr>`
      ).join('')}</tbody></table></div></div>`
    : '';

  const matchRows = [];
  for (const entry of record.entries.slice().reverse()) {
    const tournament = TBC.tournaments[entry.ti];
    const participantIndex = entry.pi;
    const matches = tournament.matches.filter((match) =>
      match.p1 === participantIndex || match.p2 === participantIndex
    ).sort((left, right) => left.key - right.key);
    for (const match of matches) {
      const opponentIndex = match.p1 === participantIndex ? match.p2 : match.p1;
      const outcome = match.st !== 0
        ? '<span class="badge">Open</span>'
        : match.w === participantIndex
          ? '<span class="badge b-2">Win</span>'
          : match.l === participantIndex
            ? '<span class="badge b-loss">Loss</span>'
            : '<span class="badge">Unresolved</span>';
      const playerSide = match.p1 === participantIndex ? 0 : 1;
      const videoLinks = [0, 1].flatMap((side) =>
        (match.videos?.[side] || []).map(([url, note], index) => {
          const sideVideos = match.videos[side];
          const label = side === playerSide ? 'POV video' : 'Opponent POV';
          const part = sideVideos.length > 1 ? ` ${index + 1}` : '';
          return `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer"${note ? ` title="${esc(note)}"` : ''}>${label}${part} ↗</a>`;
        })
      ).join(' · ');
      matchRows.push(`<tr><td class="mut small nowrap">${esc(fmtDate(tournament.date))}</td>` +
        `<td><a href="${tournamentHref(tournament)}">${esc(tournament.title)}</a>` +
        `<div class="metric-sub">${esc(bracketLabel(tournament))}</div></td>` +
        `<td class="mut small nowrap">${esc(matchRoundLabel(tournament, match))}</td>` +
        `<td>${opponentIndex >= 0 ? entryHtml(tournament.parts[opponentIndex]) : '<span class="mut">TBD</span>'}</td>` +
        `<td class="num nowrap">${perspectiveScore(match, participantIndex)}</td><td>${outcome}</td>` +
        `<td class="small">${videoLinks || '<span class="mut">–</span>'}</td></tr>`);
    }
  }

  const relationshipCards = `<div class="grid-2 section">
  <div class="card"><h2>Frequent teammates</h2>${teammateRows
    ? `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Player</th><th class="num">Entries</th><th class="num">Wins</th><th class="num">Team W–L</th></tr></thead><tbody>${teammateRows}</tbody></table></div>`
    : '<p class="mut small">No team entries — 1v1 only.</p>'}</div>
  <div class="card"><h2>Most-played opponents</h2>${opponentRows
    ? `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Opponent</th><th class="num">Played</th><th class="num">Record</th><th class="num">Win %</th></tr></thead><tbody>${opponentRows}</tbody></table></div>`
    : '<p class="mut small">No completed matches on record.</p>'}</div>
</div>`;

  const rbxNote = player.robloxUsername && player.robloxUsername.toLowerCase() !== player.username.toLowerCase()
    ? `Roblox: ${esc(player.robloxUsername)} · ` : '';

  return `<div class="crumb"><a href="${SITE_ROOT}players/">Players</a></div>
<div class="player-head"><div><h1>${esc(player.username)}</h1><div class="p-sub">${rbxNote}${displayName}${activity} · ${profile}</div></div></div>
<div class="kpis">
  ${statTile('Wins', record.wins.length.toLocaleString('en-US'), 'tournament brackets won', record.wins.length > 0)}
  ${statTile('Finals record', wlHtml(record.finalWins, record.finalLosses), `${record.finals.toLocaleString('en-US')} actual finals`)}
  ${statTile('Match record', wlHtml(record.mw, record.ml), record.matches ? `${((record.mw / record.matches) * 100).toFixed(1)}% win rate` : '')}
  ${statTile('Tournaments', record.events.toLocaleString('en-US'), `${record.entries.length.toLocaleString('en-US')} bracket entries`)}
  ${rating ? statTile('Estimated rating', String(rating.current), `Peak ${rating.peak} · ${esc(ratingDate(rating.peakSnapshot))}`) : ''}
</div>
<div class="card section"><h2>Tournament history</h2><div class="tbl-wrap"><table class="tbl">
  <thead><tr><th>Date</th><th>Tournament</th><th>Entry</th><th class="num">W–L</th><th>Result</th></tr></thead>
  <tbody>${history || '<tr><td colspan="5" class="mut">No tournament history.</td></tr>'}</tbody>
</table></div></div>${relationshipCards}${yearlyRatingCard}
<div class="card section"><h2>Match history</h2><div class="tbl-wrap"><table class="tbl">
  <thead><tr><th>Date</th><th>Tournament</th><th>Round</th><th>Opponent</th><th class="num">Score</th><th>Result</th><th>Video</th></tr></thead>
  <tbody>${matchRows.join('') || '<tr><td colspan="7" class="mut">No matches on record.</td></tr>'}</tbody>
</table></div></div>`;
}

function playersContent() {
  const top100 = ALL_PLAYERS_SORTED.slice(0, 100);
  const rows = top100.map((record, index) => {
    const player = TBC.players.get(record.uid);
    const rating = RATINGS.get(record.uid);
    return `<tr><td class="rank">${index + 1}</td><td>${playerLink(player.id)}` +
      `${player.display.toLowerCase() !== player.username.toLowerCase() ? `<div class="metric-sub">${esc(player.display)}</div>` : ''}</td>` +
      `<td class="num">${record.wins.length ? `🏆 ${record.wins.length}` : '–'}</td>` +
      `<td class="num">${wlHtml(record.mw, record.ml)}</td>` +
      `<td class="num">${record.entries.length}<div class="metric-sub">${record.events} tournaments</div></td>` +
      `<td class="num">${rating ? rating.current : '–'}</td>` +
      `<td class="num">${rating ? `${rating.peak}<div class="metric-sub">${esc(ratingDate(rating.peakSnapshot))}</div>` : '–'}</td>` +
      `<td class="mut small nowrap">${esc(fmtDate(record.last))}</td></tr>`;
  }).join('');

  return `<h1>Players</h1>
<p class="lede">Top 100 of ${ALL_PLAYERS_SORTED.length.toLocaleString('en-US')} players. Use search or filters to browse everyone.</p>
<div class="card"><div class="tbl-wrap"><table class="tbl">
  <thead><tr><th class="rank">#</th><th>Player</th><th class="num">Wins</th><th class="num">Match record</th><th class="num">Entries</th><th class="num">Rating</th><th class="num">Peak rating</th><th>Last seen</th></tr></thead>
  <tbody>${rows}</tbody>
</table></div>
<p class="card-foot"><a href="${SITE_ROOT}rankings/">Top 100 by current rating →</a><a href="${SITE_ROOT}rankings/peak/">Top 100 by peak rating →</a><a href="${SITE_ROOT}rankings/wins/">Top 100 by wins →</a></p>
</div>`;
}

function videoMatches() {
  const result = [];
  for (const tournament of TBC.tournaments) {
    for (const match of tournament.matches) {
      const count = (match.videos?.[0]?.length || 0) + (match.videos?.[1]?.length || 0);
      if (count) result.push({ tournament, match, count });
    }
  }
  return result.sort((left, right) =>
    right.tournament.date.localeCompare(left.tournament.date) ||
    right.tournament.ti - left.tournament.ti || right.match.key - left.match.key
  );
}

function videosContent() {
  const povs = [];
  for (const { tournament, match } of videoMatches()) {
    const winSide = match.w === match.p1 ? 0 : match.w === match.p2 ? 1 : -1;
    const sides = [0, 1].filter((side) => (match.videos?.[side] || []).length);
    sides.sort((a, b) => (a === winSide ? -1 : b === winSide ? 1 : a - b));
    for (const side of sides) {
      povs.push({ tournament, match, side, videos: match.videos[side], isWinner: side === winSide });
    }
  }
  const cards = povs.map(({ tournament, match, side, videos, isWinner }) => {
    const group = TBC.groups[tournament.groupIdx];
    const pi = side === 0 ? match.p1 : match.p2;
    const oppPi = side === 0 ? match.p2 : match.p1;
    const url = videos[0]?.[0];
    const ytId = url ? extractYouTubeId(url) : null;
    const chip = eventBracketChipLabel(group, tournament);
    const round = matchRoundLabel(tournament, match);
    const sessionLabel = tournament.session && tournament.session !== 'unknown' ? `Session ${tournament.session}` : '';
    const huntsLabel = tournament.bracketKind === 'hunts-bracket' ? 'Hunts bracket' : '';
    const metaParts = [fmtDate(tournament.date), sessionLabel, huntsLabel, round].filter(Boolean);
    const roleTag = (match.w >= 0 ? (isWinner ? '🏆 Winner POV' : '🥈 Finalist POV') : 'POV') +
      (videos.length > 1 ? ` · ${videos.length} parts` : '');
    const povName = pi >= 0 ? entryHtml(tournament.parts[pi]) : '<span class="mut">TBD</span>';
    const oppHtml = oppPi >= 0
      ? `<div class="vg-opp"><span class="mut">vs.</span>${oppPi === match.w ? '<span class="eb-cup">🏆</span>' : ''}${entryHtml(tournament.parts[oppPi])}</div>`
      : '';
    const thumbHtml = ytId
      ? `<a class="vg-thumb" href="${esc(url)}" target="_blank" rel="noopener noreferrer" aria-label="Watch ${esc(`${group.title} ${round}`)}">` +
        `<span class="video-thumb-img" style="background-image:url('https://i.ytimg.com/vi/${esc(ytId)}/mqdefault.jpg')" aria-hidden="true"></span>` +
        `<span class="video-thumb-tag">${esc(chip)}</span>` +
        `<span class="video-thumb-povs">${esc(roleTag)}</span>` +
        `<span class="video-thumb-play" aria-hidden="true">▶</span></a>`
      : '';
    return `<article class="video-card">${thumbHtml}<div class="vg-body">` +
      `<div class="video-card-meta">${esc(metaParts.join(' · '))}</div>` +
      `<h2 class="vg-title"><a href="${tournamentHref(tournament)}">${esc(group.title)}</a></h2>` +
      `<div class="vg-pov-who">${povName}</div>${oppHtml}` +
      `</div></article>`;
  }).join('');

  return `<h1>Match videos</h1>
<div class="video-grid">${cards}</div>`;
}

function repoLandingPage() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="google-site-verification" content="${VERIFICATION}">
<title>tbstuff — Roblox Tower Battles Tools &amp; Tournament Archive</title>
<meta name="description" content="Roblox Tower Battles competitive tournament archive, player rankings, and community tools by Kan181.">
<link rel="canonical" href="https://kan18.github.io/tbstuff/">
<link rel="icon" type="image/png" href="${SITE_ROOT}icon.png">
<link rel="stylesheet" href="${SITE_ROOT}style.css">
</head>
<body>
<main style="max-width:760px">
  <h1>tbstuff — Roblox Tower Battles Resources</h1>
  <p class="lede">Competitive tournament archive and utilities for Roblox Tower Battles maintained by Kan181.</p>
  <div class="card">
    <h2><a href="${SITE_ROOT}">Tower Battles Tournament Archive →</a></h2>
    <p class="small mut" style="margin:0 0 10px">Competitive PvP brackets, player records, estimated skill ratings, and finals videos.</p>
    <div class="chips">
      <a class="chip accent" href="${SITE_ROOT}rankings/">Current ratings</a>
      <a class="chip accent" href="${SITE_ROOT}rankings/peak/">Peak ratings</a>
      <a class="chip accent" href="${SITE_ROOT}rankings/wins/">All-time wins</a>
      <a class="chip accent" href="${SITE_ROOT}events/">Tournaments</a>
      <a class="chip accent" href="${SITE_ROOT}videos/">Match videos</a>
    </div>
  </div>
  <div class="card section">
    <h2>Utilities</h2>
    <ul style="margin:0;padding-left:20px">
      <li><a href="/tbstuff/farmer/">Farm Optimizer</a></li>
      <li><a href="/tbstuff/slotting/">Slotting the Slots</a></li>
      <li><a href="/tbstuff/half/">Half Measures 1v1 Roller</a></li>
      <li><a href="/tbstuff/gifts/">Mystery Giftstorm 2v2</a></li>
      <li><a href="/tbstuff/frost/">Frost Alchemist</a></li>
    </ul>
  </div>
</main>
</body>
</html>
`;
}

function safeRoute(value, kind) {
  if (!/^[a-z0-9-]+$/.test(value)) throw new Error(`Unsafe ${kind} route: ${value}`);
  return value;
}

function writePage(segments, html) {
  const directory = path.join(TOURNAMENT_OUTPUT, ...segments);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'index.html'), html);
}

function copyPublishedSources() {
  fs.rmSync(OUTPUT, { recursive: true, force: true });
  fs.mkdirSync(TOURNAMENT_OUTPUT, { recursive: true });
  fs.writeFileSync(path.join(OUTPUT, '.nojekyll'), '');

  for (const directory of ['farmer', 'frost', 'gifts', 'half', 'phaser', 'slotting']) {
    const source = path.join(ROOT, directory);
    if (fs.existsSync(source)) fs.cpSync(source, path.join(OUTPUT, directory), { recursive: true });
  }
  for (const file of ['app.js', 'compute.js', 'data.js', 'predictions.js', 'ratings.js', 'style.css', 'icon.png']) {
    fs.copyFileSync(path.join(SOURCE, file), path.join(TOURNAMENT_OUTPUT, file));
  }
}

function build() {
  copyPublishedSources();
  fs.writeFileSync(path.join(OUTPUT, 'index.html'), repoLandingPage());

  writePage([], pageShell({
    active: 'home',
    title: 'Tower Battles Tournament Archive',
    description: `Roblox Tower Battles competitive PvP tournament archive: ${TBC.groups.length} events, ${TBC.tournaments.length} brackets, player records, estimated skill ratings, match results, and finals videos.`,
    canonicalPath: SITE_ROOT,
    content: homeContent(),
    mainAttrs: 'data-static-route="home"',
  }));
  writePage(['rankings'], pageShell({
    active: 'rankings',
    title: 'Rankings',
    description: `Top 100 Roblox Tower Battles competitive PvP players by current estimated skill rating as of ${fmtDate(LATEST_SNAPSHOT_DATE)}, plus peak ratings, all-time wins, and yearly leaderboards.`,
    canonicalPath: SITE_ROOT + 'rankings/',
    content: rankingsCurrentContent(),
    mainAttrs: 'data-static-route="rankings:current"',
  }));
  writePage(['rankings', 'peak'], pageShell({
    active: 'rankings',
    title: 'Peak Ratings',
    description: `Top 100 Roblox Tower Battles competitive PvP players by all-time peak estimated skill rating through ${fmtDate(LATEST_SNAPSHOT_DATE)}.`,
    canonicalPath: SITE_ROOT + 'rankings/peak/',
    content: rankingsPeakContent(),
    mainAttrs: 'data-static-route="rankings:peak"',
  }));
  writePage(['rankings', 'wins'], pageShell({
    active: 'rankings',
    title: 'All-Time Wins',
    description: `Top 100 Roblox Tower Battles competitive PvP players ranked by official tournament bracket wins (2018–${ARCHIVE_YEARS[0]}).`,
    canonicalPath: SITE_ROOT + 'rankings/wins/',
    content: rankingsWinsContent(false),
    mainAttrs: 'data-static-route="rankings:wins"',
  }));
  writePage(['rankings', 'tbc2-wins'], pageShell({
    active: 'rankings',
    title: 'TBC2 Wins',
    description: `All Roblox Tower Battles players ranked by TBC2 tournament bracket wins.`,
    canonicalPath: SITE_ROOT + 'rankings/tbc2-wins/',
    content: rankingsWinsContent(true),
    mainAttrs: 'data-static-route="rankings:tbc2-wins"',
  }));
  for (const year of ARCHIVE_YEARS) {
    const yearGroups = TBC.groupsByDate.filter((group) => group.year === year);
    const yearTournaments = TBC.tournaments.filter((tournament) => tournament.year === year);
    writePage(['rankings', String(year)], pageShell({
      active: 'rankings',
      title: `${year} Rankings & Results`,
      description: `${year} Roblox Tower Battles competitive PvP rankings, year-end estimated skill ratings, top tournament winners, and all ${yearGroups.length} events (${yearTournaments.length} brackets).`,
      canonicalPath: `${SITE_ROOT}rankings/${year}/`,
      content: rankingsYearContent(year),
      mainAttrs: `data-static-route="rankings:${year}"`,
    }));
  }
  writePage(['events'], pageShell({
    active: 'events',
    title: 'Tournaments',
    description: `Browse all ${TBC.groups.length} archived Roblox Tower Battles competitive tournaments (${TBC.tournaments.length} brackets), champions, finalists, dates, and videos.`,
    canonicalPath: SITE_ROOT + 'events/',
    content: eventsContent(),
    mainAttrs: 'data-static-route="events"',
  }));
  writePage(['players'], pageShell({
    active: 'players',
    title: 'Players',
    description: `Browse tournament histories, wins, match records, and estimated skill ratings for ${TBC.agg.size} Roblox Tower Battles competitive players.`,
    canonicalPath: SITE_ROOT + 'players/',
    content: playersContent(),
    mainAttrs: 'data-static-route="players"',
  }));
  writePage(['compare'], pageShell({
    active: 'compare',
    title: 'Compare Players',
    description: 'Compare Roblox Tower Battles players’ estimated skill rating histories on one interactive graph.',
    canonicalPath: SITE_ROOT + 'compare/',
    robots: 'noindex, follow',
    content: '<h1>Compare players</h1><p class="lede">Overlay players’ estimated rating histories.</p>' +
      '<div class="card"><p class="mut">Loading the interactive comparison…</p></div>',
    mainAttrs: 'data-static-route="compare"',
  }));
  writePage(['videos'], pageShell({
    active: 'videos',
    title: 'Match Videos',
    description: 'Watch archived finals and match videos from Roblox Tower Battles competitive tournaments.',
    canonicalPath: SITE_ROOT + 'videos/',
    content: videosContent(),
    mainAttrs: 'data-static-route="videos"',
  }));

  for (const tournament of TBC.tournaments) {
    const route = safeRoute(tournament.slug, 'tournament');
    writePage(['t', route], pageShell({
      active: 'events',
      title: tournament.title,
      description: tournamentSummaryText(tournament),
      canonicalPath: tournamentHref(tournament),
      content: tournamentContent(tournament),
      mainAttrs: `data-static-route="tournament:${esc(tournament.slug)}"`,
    }));
  }

  for (const player of TBC.players.values()) {
    const route = safeRoute(player.route, 'player');
    const record = TBC.agg.get(player.id) || {
      entries: [], wins: [], finals: 0, finalWins: 0, finalLosses: 0,
      mw: 0, ml: 0, matches: 0, events: 0, first: null, last: null,
      mates: new Map(), opp: new Map(),
    };
    const rating = RATINGS.get(player.id);
    const ratingAttrs = rating
      ? ` data-rating-current="${rating.current}" data-rating-current-date="${esc(ratingDate(rating.currentSnapshot))}"` +
        ` data-rating-peak="${rating.peak}" data-rating-peak-date="${esc(ratingDate(rating.peakSnapshot))}"`
      : '';
    writePage(['p', route], pageShell({
      active: 'players',
      title: `${player.username} Tournament Record`,
      description: playerSummaryText(player, record, rating),
      canonicalPath: playerHref(player.id),
      content: playerContent(player),
      mainAttrs: `data-static-route="player:${esc(player.id)}"${ratingAttrs}`,
    }));
  }

  const latestVideoDate = videoMatches()[0]?.tournament.date || LATEST_TOURNAMENT_DATE;
  const miniSitemapEntries = [
    { loc: SITE_URL, lastmod: LATEST_TOURNAMENT_DATE },
    { loc: SITE_URL + 'rankings/', lastmod: LATEST_SNAPSHOT_DATE || LATEST_TOURNAMENT_DATE },
    { loc: SITE_URL + 'rankings/peak/', lastmod: LATEST_SNAPSHOT_DATE || LATEST_TOURNAMENT_DATE },
    { loc: SITE_URL + 'rankings/wins/', lastmod: LATEST_TOURNAMENT_DATE },
    { loc: SITE_URL + 'rankings/tbc2-wins/', lastmod: LATEST_TOURNAMENT_DATE },
    ...ARCHIVE_YEARS.map((year) => {
      const yearLast = TBC.tournaments
        .filter((tournament) => tournament.year === year)
        .reduce((latest, t) => (t.date > latest ? t.date : latest), '');
      return { loc: `${SITE_URL}rankings/${year}/`, lastmod: yearLast };
    }),
    { loc: SITE_URL + 'events/', lastmod: LATEST_TOURNAMENT_DATE },
    { loc: SITE_URL + 'players/', lastmod: LATEST_TOURNAMENT_DATE },
    { loc: SITE_URL + 'videos/', lastmod: latestVideoDate },
  ];
  const fullSitemapEntries = [
    ...miniSitemapEntries,
    ...TBC.tournaments.map((tournament) => ({
      loc: 'https://kan18.github.io' + tournamentHref(tournament),
      lastmod: tournament.date,
    })),
    ...[...TBC.players.values()].map((player) => ({
      loc: 'https://kan18.github.io' + playerHref(player.id),
      lastmod: TBC.agg.get(player.id)?.last || LATEST_TOURNAMENT_DATE,
    })),
  ];

  const renderSitemapXml = (entries) => '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    entries.map(({ loc, lastmod }) =>
      `  <url><loc>${esc(loc)}</loc>${lastmod ? `<lastmod>${esc(lastmod)}</lastmod>` : ''}</url>`
    ).join('\n') +
    '\n</urlset>\n';

  fs.writeFileSync(path.join(TOURNAMENT_OUTPUT, 'sitemap.xml'), renderSitemapXml(fullSitemapEntries));
  fs.writeFileSync(path.join(TOURNAMENT_OUTPUT, 'sitemap-mini.xml'), renderSitemapXml(miniSitemapEntries));

  console.log(JSON.stringify({
    output: path.relative(ROOT, OUTPUT),
    events: TBC.groups.length,
    tournaments: TBC.tournaments.length,
    players: TBC.players.size,
    rankingPages: 4 + ARCHIVE_YEARS.length,
    sitemapUrls: fullSitemapEntries.length,
    sitemapMiniUrls: miniSitemapEntries.length,
  }, null, 2));
}

build();
