#!/usr/bin/env python3
"""Monthly visa guide check.

Fetches the official pages listed in config.json, reads the visa lists on
them, and compares them with the data files in visaguide/data. It then:

* updates a passport's status in the data file when the change is clear,
* saves a snapshot of what each page said (in snapshots/), so the next run
  can show exactly what changed on the page,
* writes a plain-words report (report.md) for the pull request.

It never deletes passports, never adds new ones and never rewrites notes:
those are listed in the report for a person to do by hand.

Only the Python standard library is used. Run with --offline DIR to read
saved pages from DIR/<source id>.html instead of the internet (for testing).
"""
import argparse
import datetime
import difflib
import html
import json
import os
import re
import sys
import unicodedata
import urllib.error
import urllib.request
from html.parser import HTMLParser

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, "..", ".."))
DATA = os.path.join(REPO, "visaguide", "data")
SNAP = os.path.join(HERE, "snapshots")
UA = "Mozilla/5.0 (compatible; oseanography-visa-guide-checker; +https://oseanography.github.io/visaguide/)"


class SourceError(Exception):
    pass


# ---------------------------------------------------------------- fetching

def fetch(src, offline):
    """Downloads a source page. Returns (page, n): n is 0 for the main url,
    or 1, 2, ... for the first, second ... address in the source's optional
    "fallbacks" list, tried in order when the main one cannot be read
    (some government sites refuse requests from GitHub's servers)."""
    urls = [src["url"]] + list(src.get("fallbacks", []))
    if offline:
        for n in range(len(urls)):
            path = os.path.join(offline, src["id"] + (f"-alt{n}" if n else "") + ".html")
            if os.path.exists(path):
                with open(path, encoding="utf-8") as f:
                    return f.read(), n
        raise SourceError("could not download the page (no saved copy for testing)")
    errors = []
    for n, url in enumerate(urls):
        req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept-Language": "en"})
        last = None
        for _ in range(3):
            try:
                with urllib.request.urlopen(req, timeout=60) as r:
                    raw = r.read()
                    charset = r.headers.get_content_charset() or "utf-8"
                    return raw.decode(charset, errors="replace"), n
            except urllib.error.HTTPError as e:  # the site said no: retrying won't help
                last = e
                if e.code in (401, 403, 404, 410, 451):
                    break
            except Exception as e:  # network trouble: try again
                last = e
        errors.append(f"{url}: {last}")
    raise SourceError("could not download the page (" + "; ".join(errors) + ")")


# ------------------------------------------------------- turning HTML into blocks

BLOCK_TAGS = {"h1", "h2", "h3", "h4", "h5", "h6", "li", "p", "dt", "dd", "caption"}
SKIP_TAGS = {"script", "style", "noscript", "nav", "header", "footer", "svg", "template"}


class Blocks(HTMLParser):
    """Reads HTML into a flat list of (tag, text) blocks.

    Headings, list items and paragraphs become one block each; a table row
    becomes ("tr", [cell, cell, ...]). Only text inside <main> is kept when
    the page has a <main> element.
    """

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.blocks = []
        self.main_blocks = None
        self.in_main = 0
        self.skip = 0
        self.stack = []
        self.buf = []
        self.row = None
        self.cell = None

    def _flush(self):
        text = clean("".join(self.buf))
        self.buf = []
        if text and self.stack and not self.skip:
            self._emit((self.stack[-1], text))

    def _emit(self, block):
        self.blocks.append(block)
        if self.in_main and self.main_blocks is not None:
            self.main_blocks.append(block)

    def handle_starttag(self, tag, attrs):
        if tag in ("br",):
            self.handle_data(" ")
            return
        if tag in SKIP_TAGS:
            self.skip += 1
            return
        if tag == "main":
            self.in_main += 1
            if self.main_blocks is None:
                self.main_blocks = []
            return
        if tag == "tr":
            self.row = []
            return
        if tag in ("td", "th") and self.row is not None:
            self.cell = []
            return
        if self.cell is not None:
            return  # anything inside a table cell is part of that cell
        if tag in BLOCK_TAGS:
            self._flush()
            self.stack.append(tag)

    def handle_endtag(self, tag):
        if tag in SKIP_TAGS:
            self.skip = max(0, self.skip - 1)
            return
        if tag == "main":
            self.in_main = max(0, self.in_main - 1)
            return
        if tag in ("td", "th") and self.cell is not None:
            self.row.append(clean("".join(self.cell)))
            self.cell = None
            return
        if tag == "tr" and self.row is not None:
            if any(self.row) and not self.skip:
                self._emit(("tr", self.row))
            self.row = None
            return
        if self.cell is not None:
            return
        if tag in BLOCK_TAGS and tag in self.stack:
            self._flush()
            while self.stack and self.stack.pop() != tag:
                pass

    def handle_data(self, data):
        if self.skip:
            return
        if self.cell is not None:
            self.cell.append(data)
        else:
            self.buf.append(data)


def clean(s):
    return re.sub(r"\s+", " ", html.unescape(s or "").replace("\xa0", " ")).strip()


def blocks_of(page):
    p = Blocks()
    p.feed(page)
    p.close()
    return p.main_blocks if p.main_blocks else p.blocks


def page_text(page):
    out = []
    for tag, text in blocks_of(page):
        out.append(" | ".join(text) if tag == "tr" else text)
    return out


def updated_date(lines):
    """Finds a GOV.UK style 'Updated 10 December 2026' date."""
    for line in lines:
        m = re.search(r"\bUpdated:?\s+(\d{1,2} \w+ \d{4})", line)
        if m:
            return m.group(1)
    return None


def parse_date(s):
    for fmt in ("%d %B %Y", "%d %b %Y", "%B %Y", "%b %Y"):
        try:
            return datetime.datetime.strptime(s.replace("Sept ", "Sep "), fmt).date()
        except ValueError:
            pass
    return None


def same_date(a, b):
    da, db = parse_date(a), parse_date(b)
    return a == b if da is None or db is None else da == db


def short_date(s):
    d = parse_date(s)
    if d is None:
        return s
    if re.match(r"^\d", s):
        return f"{d.day} {d.strftime('%b')} {d.year}"
    return f"{d.strftime('%B')} {d.year}"


# ---------------------------------------------------------------- names

def norm(s):
    s = unicodedata.normalize("NFKD", s)
    s = "".join(c for c in s if not unicodedata.combining(c))
    s = s.lower().replace("’", "'").replace("&", "and")
    s = re.sub(r"\s*\[\d+\]", "", s)      # footnote markers like [3]
    s = re.sub(r"[*^※#%]+", "", s)        # other footnote markers
    s = re.sub(r"^st\.? ", "saint ", s)
    s = re.sub(r"\s+", " ", s).strip(" .,;:")
    return s.replace("u.s.a.", "usa").replace("u.s.a", "usa")


class Names:
    def __init__(self, config, passports):
        self.table = {}
        for p in passports:
            self.table[norm(p)] = p
        try:
            with open(os.path.join(DATA, "aliases.json"), encoding="utf-8") as f:
                aliases = json.load(f)
        except OSError:
            aliases = {}
        for p, others in aliases.items():
            if p in passports and isinstance(others, list):
                for o in others:
                    self.table.setdefault(norm(o), p)
        for k, v in config.get("names", {}).items():
            if v in passports:
                self.table[norm(k)] = v
        self.ignore = [norm(x) for x in config.get("ignore", [])]

    def search(self, text):
        """Returns the one passport name found inside a longer text, else None."""
        n = norm(text)
        best = None
        for k, p in self.table.items():
            if len(k) <= 3:
                continue
            m = re.search(r"(?<![a-z])" + re.escape(k) + r"(?![a-z])", n)
            if m and (best is None or m.start() < best[0] or (m.start() == best[0] and len(k) > best[1])):
                best = (m.start(), len(k), p)
        return best[2] if best else None

    def find(self, name):
        n = norm(name)
        base = re.sub(r"\s*\(.*?\)\s*", " ", n).strip()
        if any(i in base for i in self.ignore):
            return "IGNORE"
        tries = [n]
        peel = n
        while re.search(r"\s*\([^()]*\)\s*$", peel):
            peel = re.sub(r"\s*\([^()]*\)\s*$", "", peel)
            tries.append(peel)
        tries += [re.sub(r"\s*\(.*?\)\s*", " ", n).strip(), re.sub(r"^the ", "", n)]
        if "," in n:  # "Korea, Republic of" -> "Republic of Korea"
            a, b = n.split(",", 1)
            tries.append(f"{b.strip()} {a.strip()}")
        for t in tries:
            t = re.sub(r"\s+", " ", t).strip()
            if t in self.table:
                return self.table[t]
        return None


# ---------------------------------------------------------------- readers
# Each reader returns {"items": [raw lines for the snapshot],
#                      "status": {passport: (status, transitVisa or None)},
#                      "unmatched": [source names we could not match]}

def section_items(blocks, start_test, stop_tags=("h1", "h2")):
    items, inside = [], False
    for tag, text in blocks:
        if tag in stop_tags:
            inside = start_test(text)
            continue
        if inside and tag == "li":
            items.append(text)
    return items


def read_uk_carriers(page, names):
    blocks = blocks_of(page)

    def is_list1(h):
        h = h.lower()
        return "need a visa to enter or transit the uk" in h and "landside" not in h

    def is_list2(h):
        h = h.lower()
        return "need a visa to enter or transit the uk" in h and "landside" in h

    list1 = section_items(blocks, is_list1)
    list2 = section_items(blocks, is_list2)
    if len(list1) < 20 or len(list2) < 10:
        raise SourceError("could not find the two visa national lists on the page (the page layout may have changed)")
    status, unmatched = {}, []
    for raw, transit in [(x, False) for x in list2] + [(x, True) for x in list1]:
        p = names.find(raw)
        if p == "IGNORE":
            continue
        if not p:
            unmatched.append(raw)
            continue
        old = status.get(p)
        # If a passport is on both lists (for example by passport type), the
        # stricter list (needs an airside transit visa too) wins.
        status[p] = ("visa", transit or (old[1] if old else False))
    items = ["Visa and airside transit visa: " + x for x in list1] + ["Visa (landside transit only): " + x for x in list2]
    return {"items": items, "status": status, "unmatched": unmatched, "updated": updated_date(page_text(page))}


def read_uk_eta(page, names):
    blocks = blocks_of(page)
    items, inside = [], False
    for tag, text in blocks:
        if "ETANL 1.1" in text:
            inside = True
            continue
        if inside and tag in ("h1", "h2", "h3") and items:
            break
        if inside and tag == "li":
            t = text.strip()
            # skip group headers such as "(a) on or after 15 November 2023:"
            if re.match(r"^\(?[a-z]\)", t) or "on or after" in t.lower() or len(t) > 80:
                # a group header can carry a country, e.g. "Qatar (on or after ...)"
                hit = names.search(t)
                if hit:
                    items.append(hit)
                continue
            items.append(re.sub(r"^\d+\.\s*", "", t))
    if not items:
        raise SourceError("could not find the ETA national list (ETANL 1.1) on the page")
    status, unmatched = {}, []
    for raw in items:
        p = names.find(raw)
        if p == "IGNORE":
            continue
        if not p:
            unmatched.append(raw)
            continue
        status[p] = ("eta", None)
    return {"items": items, "status": status, "unmatched": unmatched, "updated": updated_date(page_text(page))}


HK_ORDER = ["free180", "free90", "free30", "free14", "free7", "par", "visa"]


def hk_row_status(cells):
    rest = " ".join(cells[2:]).lower()
    m = re.search(r"(\d+)\s*days?", rest)
    if "pre-arrival registration" in rest:
        return "par"
    if m:
        st = "free" + m.group(1)
        return st if st in HK_ORDER else None
    if "visa required" in rest or "require visa" in rest:
        return "visa"
    return None


def read_hk_immd(page, names):
    rows = [cells for tag, cells in blocks_of(page) if tag == "tr" and len(cells) >= 3 and re.fullmatch(r"\d+\.?", cells[0].strip())]
    if not rows:
        raise SourceError("could not find the numbered Part II table on the page")
    items, unmatched, best = [], [], {}
    for cells in rows:
        items.append(" | ".join(c for c in cells[1:] if c))
        p = names.find(cells[1])
        if p == "IGNORE":
            continue
        if not p:
            unmatched.append(cells[1])
            continue
        st = hk_row_status(cells)
        if st is None:
            unmatched.append(cells[1] + " (could not read its visa-free period)")
            continue
        # A country can have several rows (for example biometric and
        # non-biometric passports). The card shows the best one; the note
        # explains the rest.
        if p not in best or HK_ORDER.index(st) < HK_ORDER.index(best[p]):
            best[p] = st
    text = page_text(page)
    upd = None
    for line in text:
        m = re.search(r"updated in (\w+ \d{4})", line)
        if m:
            upd = m.group(1)
    return {"items": items, "status": {p: (s, None) for p, s in best.items()}, "unmatched": unmatched, "updated": upd}


def read_text(page, names):
    lines = page_text(page)
    if len(lines) < 3:
        raise SourceError("the page came back almost empty")
    return {"items": lines, "status": {}, "unmatched": [], "updated": updated_date(lines)}


def wiki_section(page, pattern):
    """Returns the wikitext of the first section whose heading matches pattern."""
    out, level = [], None
    for line in page.splitlines():
        h = re.match(r"^(=+)\s*(.*?)\s*=+\s*$", line)
        if h:
            if level is not None and len(h.group(1)) <= level:
                break
            if level is None and re.search(pattern, h.group(2), re.I):
                level = len(h.group(1))
        if level is not None:
            out.append(line)
    return "\n".join(out) if out else None


def read_wiki_keywords(page, names, keywords, section=None):
    # page is raw wikitext; keep only paragraphs and table rows about the keywords
    if section:
        part = wiki_section(page, section)
        if part:
            page = part
    keep = []
    for para in re.split(r"\n\s*\n|\n(?=\|-)", page):
        p = para.strip()
        if p and any(k in p.lower() for k in keywords):
            keep.append(re.sub(r"<ref[^>]*/>|<ref.*?</ref>", "", p, flags=re.S))
    if not keep:
        raise SourceError("could not find the paragraphs about mainland China, Macao and Taiwan")
    lines = [l for k in keep for l in k.splitlines() if l.strip()]
    return {"items": lines, "status": {}, "unmatched": [], "updated": None}


FLAG_RE = re.compile(r"\{\{\s*(?:flag|flagu|flagcountry|flagicon|flag icon|flagdeco|flaglink)\s*\|\s*([^|}]+)", re.I)


def classify(context, rules):
    c = context.lower()
    if any(re.search(x, c) for x in rules.get("skip", [])):
        return "SKIP"
    for pattern, cat in rules.get("sections", []):
        if re.search(pattern, c):
            return cat
    return None


def read_wiki_policy(page, names, rules):
    """Reads a Wikipedia 'Visa policy of ...' article (raw wikitext).

    Countries are found through their flag templates ({{flag|France}}), and
    each one gets the category of the heading or label it is listed under
    (for example "Visa not required (90 days)" -> free90). The rules for
    turning headings into categories are in config.json.
    """
    headings = {}
    labels = []
    found = {}          # passport -> set of categories
    lines_seen = []
    for line in page.splitlines():
        h = re.match(r"^(=+)\s*(.*?)\s*=+\s*$", line)
        if h:
            level = len(h.group(1))
            headings = {k: v for k, v in headings.items() if k < level}
            headings[level] = h.group(2)
            labels = []
            continue
        flags = FLAG_RE.findall(line)
        if not flags and rules.get("links_as_countries"):
            m = re.match(r"^\*+\s*\[\[([^|\]]+)", line)
            if m:
                flags = [m.group(1)]
        if flags and any(re.search(x, line.lower()) for x in rules.get("skip_line", [])):
            continue
        if not flags:
            t = re.sub(r"<ref.*?(</ref>|/>)", "", line).strip()
            t2 = re.sub(r"[{}|'\[\]!;:*#=-]", "", t).strip()
            if (t2 and len(t2) < 150 and not t.startswith(("{{div", "{{col", "{{refbegin", "|}", "{|", "[[File", "[[Image"))
                    and not re.match(r"^\|?\s*(valign|style|class|colspan|rowspan|align|width|scope)\b", t)):
                labels.append(t2)
            continue
        chain = " / ".join(headings[k] for k in sorted(headings))
        # use the newest label under this heading that says something useful
        cat, context = None, chain
        for lbl in reversed(labels[-6:]):
            c = classify(chain + " / " + lbl, rules)
            if c:
                cat, context = c, chain + " / " + lbl
                break
        if cat is None:
            cat = classify(chain, rules)
        if cat is None:
            # a table row may carry its own "90 days" style text
            m = re.search(r"(\d+)\s*days", line.lower())
            if m and rules.get("days_from_line"):
                cat = "free" + m.group(1)
        if cat in (None, "SKIP"):
            continue
        for name in flags:
            p = names.find(name.strip())
            if p and p != "IGNORE":
                found.setdefault(p, set()).add(cat)
                lines_seen.append(f"{cat} | {p} | under: {context.strip(' /')[:150]}")
    return {"items": sorted(set(lines_seen)), "found": found, "status": {}, "unmatched": [], "updated": None}


def wiki_differences(data, found, compat, words, manual):
    """Lists passports where Wikipedia and the guide disagree."""
    out = []
    statuses = data.get("statuses", {})
    transit_listed = sum(1 for cats in found.values() if "transit" in cats)
    # Wikipedia's transit list can be partial: only say "Wikipedia does not
    # list it" when its list is about as long as the guide's.
    guide_transit = sum(1 for e in data["entries"] if e.get("transitVisa"))
    for e in data["entries"]:
        p = e["passport"]
        if p in manual:
            continue  # special cases: rules too detailed to compare
        cats = found.get(p, set())
        main = {c for c in cats if c != "transit"}
        if main:
            ok = any(e["status"] in compat.get(c, [c]) for c in main)
            if not ok:
                wiki_words = " or ".join(sorted({words.get(c) or label(statuses, compat.get(c, [c])[0]) for c in main}))
                out.append(f"{p}: Wikipedia says **{wiki_words}**, the guide says **{label(statuses, e['status'])}**")
        if transit_listed >= 10:
            if "transit" in cats and not e.get("transitVisa") and e["status"] == "visa":
                out.append(f"{p}: Wikipedia lists it as needing an airside transit visa, the guide does not")
            elif "transit" not in cats and e.get("transitVisa") and transit_listed >= 0.8 * guide_transit:
                out.append(f"{p}: the guide says it needs an airside transit visa, Wikipedia does not list it")
    return out


# ---------------------------------------------------------------- comparing

def load_json(path):
    with open(path, encoding="utf-8") as f:
        raw = f.read()
    return json.loads(raw), raw.endswith("\n")


def save_json(path, data, newline):
    with open(path, "w", encoding="utf-8") as f:
        f.write(json.dumps(data, indent=1, ensure_ascii=False) + ("\n" if newline else ""))


def snapshot_diff(src_id, items):
    path = os.path.join(SNAP, src_id + ".txt")
    new = "\n".join(items) + "\n"
    old = None
    if os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            old = f.read()
    return path, old, new


def label(statuses, st):
    return statuses.get(st, {}).get("label", st)


def compare_uk(data, results, manual):
    """Works out each UK passport's status from the two GOV.UK lists."""
    carriers = results.get("uk-visa-nationals")
    eta = results.get("uk-eta-list")
    if not carriers or not eta:
        return {}
    want = {}
    for e in data["entries"]:
        p = e["passport"]
        if p in manual:
            continue
        if p in carriers["status"]:
            want[p] = carriers["status"][p]
        elif p in eta["status"]:
            want[p] = ("eta", False)
        else:
            want[p] = ("missing", None)
    return want


def compare_hk(data, results, manual):
    immd = results.get("hk-immd-part2")
    if not immd:
        return {}
    want = {}
    for e in data["entries"]:
        p = e["passport"]
        if p in manual:
            continue
        if p in immd["status"]:
            want[p] = (immd["status"][p][0], None)
        elif e["status"] not in ("unknown", "free7"):
            # not listed = "nationals of other countries", the 7-day rule
            want[p] = ("missing", None)
    return want


COMPARE = {"uk": compare_uk, "hk": compare_hk}
READERS = {"uk-carriers": read_uk_carriers, "uk-eta": read_uk_eta, "hk-immd": read_hk_immd, "text": read_text}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--offline", help="folder with saved pages, for testing")
    ap.add_argument("--report", default=os.path.join(REPO, "visa-report.md"))
    args = ap.parse_args()

    with open(os.path.join(HERE, "config.json"), encoding="utf-8") as f:
        config = json.load(f)
    with open(os.path.join(DATA, "destinations.json"), encoding="utf-8") as f:
        dests = json.load(f)["destinations"]
    os.makedirs(SNAP, exist_ok=True)
    today = datetime.date.today().isoformat()

    auto, by_hand, page_changes, problems = [], [], [], []
    data_changed = False
    checked_ok = []
    wiki_report = []

    for d in dests:
        did, dname = d["id"], d["name"]
        conf = config["destinations"].get(did)
        if not conf:
            by_hand.append(f"**{dname}**: the bot has no settings for this destination yet, so it was not checked. Add it to `.github/visa-bot/config.json`.")
            continue
        path = os.path.join(REPO, "visaguide", d["file"])
        data, newline = load_json(path)
        passports = [e["passport"] for e in data["entries"]]
        names = Names(config, passports)
        manual = set(conf.get("manual", []))
        results, failed = {}, False

        for src in conf["sources"]:
            sid = src["id"]
            try:
                page, alt = fetch(src, args.offline)
                if src["kind"] == "wiki-policy":
                    res = read_wiki_policy(page, names, src["rules"])
                    if len(res["found"]) < src.get("min_items", 50):
                        by_hand.append(f"**{dname}**: the bot could only read {len(res['found'])} countries from {src['page']}, so its Wikipedia comparison is incomplete. Wikipedia may have changed how the article is laid out.")
                    diffs = wiki_differences(data, res["found"], src.get("compat", {}), src.get("words", {}), manual)
                    # What the bot read, to help fix it if Wikipedia changes layout.
                    # Saved with the pull request; not used to spot changes.
                    with open(os.path.join(SNAP, sid + "-readout.txt"), "w", encoding="utf-8") as f:
                        f.write(f"{len(res['found'])} passports read from {src['page']}\n" + "\n".join(res["items"]) + "\n")
                    res["items"] = diffs or ["(no differences)"]
                    res["wiki_diffs"] = diffs
                elif src["kind"] == "wiki-keywords":
                    res = read_wiki_keywords(page, names, [k.lower() for k in src["keywords"]], src.get("section"))
                else:
                    res = READERS[src["kind"]](page, names)
                if src["kind"] != "wiki-policy" and src.get("min_items") and len(res["items"]) < src["min_items"]:
                    raise SourceError(f"found only {len(res['items'])} countries, expected at least {src['min_items']} (the page layout may have changed)")
            except SourceError as e:
                if src.get("soft") and str(e).startswith("could not download"):
                    # A site known to block automated checks: ask for a look by hand
                    # instead of stopping the whole destination.
                    by_hand.append(f"**{dname}**: the bot could not open {src.get('page', src['url'])}: {e}. Please open it yourself and check nothing changed since {data.get('lastChecked', 'the last check')}.")
                    continue
                problems.append(f"**{dname}**: {src.get('page', src['url'])} — {e}")
                failed = True
                continue
            results[sid] = res
            for u in res["unmatched"]:
                by_hand.append(f"**{dname}**: the page lists “{u}”, which the bot could not match to a passport in the guide. If it is a new country, add it by hand; if it is a different spelling, add it to `names` in `.github/visa-bot/config.json`.")
            if res.get("wiki_diffs") is not None:
                wiki_report.append((dname, src["page"], res["wiki_diffs"]))
            # A fallback page reads differently from the main one, so it keeps its own copy.
            snap_path, old, new = snapshot_diff(sid + (f"-alt{alt}" if alt else ""), res["items"])
            if old != new:
                link = src.get("page", src["url"]) if not alt else src["fallbacks"][alt - 1]
                if old is None:
                    page_changes.append((dname, link, None))
                else:
                    diff = list(difflib.unified_diff(old.splitlines(), new.splitlines(), "before", "now", n=0, lineterm=""))
                    page_changes.append((dname, link, [l for l in diff[2:] if not l.startswith("@@")]))
                with open(snap_path, "w", encoding="utf-8") as f:
                    f.write(new)
            # keep the "(updated ...)" date in the source title current
            if res.get("updated"):
                for s in data.get("sources", []):
                    if s.get("url", "").split("#")[0] == src["url"].split("#")[0] and "(updated" in s.get("title", ""):
                        m = re.search(r"\(updated ([^)]*)\)", s["title"])
                        if m and same_date(m.group(1), res["updated"]):
                            continue
                        t = s["title"].replace(m.group(0), f"(updated {short_date(res['updated'])})")
                        if t != s["title"]:
                            auto.append(f"**{dname}**: source date changed: “{s['title']}” → “{t}”")
                            s["title"] = t

        if failed:
            # Do not change anything for a destination we could not fully read.
            continue

        want = COMPARE.get(did, lambda *a: {})(data, results, manual)
        statuses = data.get("statuses", {})
        changed_here = False
        for e in data["entries"]:
            p = e["passport"]
            if p not in want:
                continue
            st, transit = want[p]
            if st == "missing":
                by_hand.append(f"**{dname}**: {p} is no longer on the official lists (now: {label(statuses, e['status'])}). Please check it by hand.")
                continue
            if st not in statuses:
                by_hand.append(f"**{dname}**: {p} now has a status the guide has no colour for (“{st}”). Please check it by hand.")
                continue
            old_st, old_tr = e["status"], bool(e.get("transitVisa"))
            new_tr = old_tr if transit is None else bool(transit)
            if st == old_st and new_tr == old_tr:
                continue
            words = []
            if st != old_st:
                words.append(f"{label(statuses, old_st)} → **{label(statuses, st)}**")
                e["status"] = st
            if new_tr != old_tr:
                words.append("now needs an airside transit visa" if new_tr else "no longer needs an airside transit visa")
                if new_tr:
                    e["transitVisa"] = True
                else:
                    e.pop("transitVisa", None)
            msg = f"**{dname}**: {p}: " + "; ".join(words)
            if e.get("note"):
                msg += f". This card has a note (“{e['note']}”): please check it still reads right."
            auto.append(msg)
            changed_here = True

        if changed_here or any(a.startswith(f"**{dname}**: source date") for a in auto):
            data_changed = True
        checked_ok.append((path, data, newline))

    # Every destination that was read without problems gets today's date,
    # but only when there is something to send for review (otherwise the
    # run changes nothing at all).
    if data_changed or page_changes:
        for path, data, newline in checked_ok:
            data["lastChecked"] = today
            save_json(path, data, newline)

    # ------------------------------------------------------------ report
    first_run = all(c[2] is None for c in page_changes) and page_changes
    out = ["Hi Sean! This is the monthly visa check. Here is what it found on the official pages.", ""]
    if auto:
        out += ["### Changed automatically in the guide", ""] + [f"- {a}" for a in auto] + [""]
    if by_hand:
        out += ["### Please check by hand", "", "The bot did not change these, because they need a person's judgement.", ""] + [f"- [ ] {b}" for b in by_hand] + [""]
    if problems:
        out += ["### Pages the bot could not read", "", "Nothing was changed for these destinations. If this keeps happening, the page has probably been redesigned and the bot needs a fix.", ""] + [f"- {p}" for p in problems] + [""]
    if wiki_report and (auto or by_hand or problems or page_changes):
        out += ["### Where Wikipedia and the guide disagree", "", "The bot never changes the guide because of Wikipedia. The official pages win, but a difference can be a hint that something changed, or that a card needs a closer look.", ""]
        for dname, link, diffs in wiki_report:
            if diffs:
                out += [f"**{dname}** ({link}):", ""] + [f"- [ ] {x}" for x in diffs] + [""]
            else:
                out += [f"**{dname}**: no differences with {link}.", ""]
    if page_changes:
        out += ["### What changed on the pages", ""]
        for dname, link, diff in page_changes:
            if diff is None:
                out.append(f"- **{dname}**: first copy of {link} saved, so next month's check can show what changed.")
            else:
                out += [f"<details><summary><b>{dname}</b>: {link} ({len(diff)} lines changed)</summary>", "", "Lines starting with − were removed, lines starting with + are new.", "", "```diff"] + diff[:300] + ["```", "</details>", ""]
        out.append("")
    if not (auto or by_hand or problems or page_changes):
        out = ["Monthly visa check: no changes on any official page."]
    out += ["", "---", "_Made by the monthly visa bot (`.github/workflows/visa-check.yml`). Merging this pull request publishes the changes on the guide. If something looks wrong, leave a comment instead of merging._"]
    with open(args.report, "w", encoding="utf-8") as f:
        f.write("\n".join(out) + "\n")

    summary = {
        "data_changed": data_changed,
        "pages_changed": bool(page_changes),
        "needs_attention": bool(by_hand or problems),
        "problems": bool(problems),
        "first_run": bool(first_run),
    }
    print(json.dumps(summary))
    gh_out = os.environ.get("GITHUB_OUTPUT")
    if gh_out:
        with open(gh_out, "a") as f:
            for k, v in summary.items():
                f.write(f"{k}={'true' if v else 'false'}\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
