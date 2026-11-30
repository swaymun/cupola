#!/usr/bin/env python3
"""Hitches and long app updates from an Animation Hitches trace.

  hitch-summary.py RUN.trace [--min-ms 50]

Exports the trace's `hitches` and `hitches-updates` tables with xctrace and prints each hitch (when, how long, what
Instruments blames) and each app update of at least --min-ms (the time the app took to produce a frame). Times are
seconds since the recording began; match them to the scenario's steps. No app content.
"""
import argparse
import subprocess
import sys
import xml.etree.ElementTree as ET


def table(trace, schema):
    out = subprocess.run(['xcrun', 'xctrace', 'export', '--input', trace, '--xpath',
                          f'/trace-toc/run[@number="1"]/data/table[@schema="{schema}"]'], capture_output=True, text=True)
    if out.returncode or not out.stdout.strip():
        raise SystemExit(f'xctrace could not export {schema} from {trace}: {out.stderr.strip()[:200]}')
    root = ET.fromstring(out.stdout)
    columns = [column.find('mnemonic').text for column in root.iter('col')]
    ids, rows = {}, []
    for row in root.iter('row'):
        values = []
        for cell in list(row):
            for element in cell.iter():
                if element.get('id') is not None:
                    ids[element.get('id')] = element
            cell = ids[cell.get('ref')] if cell.get('ref') is not None else cell
            values.append(cell.text if cell.tag in ('start-time', 'duration') else cell.get('fmt'))
        rows.append(dict(zip(columns, values)))
    return rows


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('trace')
    ap.add_argument('--min-ms', type=float, default=50)
    args = ap.parse_args()
    hitches = table(args.trace, 'hitches')
    print(f'{len(hitches)} hitches, {round(sum(int(h["duration"]) for h in hitches) / 1e6)} ms in all')
    for hitch in hitches:
        print(f'{int(hitch["start"]) / 1e9:8.2f} s {int(hitch["duration"]) / 1e6:8.1f} ms  {hitch.get("narrative-description") or ""}')
    seen = set()
    print(f'--- app updates of {args.min_ms:g} ms or more')
    for update in table(args.trace, 'hitches-updates'):
        key = (update['start'], update['duration'])
        if int(update['duration']) / 1e6 >= args.min_ms and key not in seen:
            seen.add(key)
            print(f'{int(update["start"]) / 1e9:8.2f} s {int(update["duration"]) / 1e6:8.1f} ms')
    return 0


if __name__ == '__main__':
    sys.exit(main())
