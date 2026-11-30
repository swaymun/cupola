#!/usr/bin/env python3
"""Reads the Diagnostics journal of measured runs (apps/ios/control/benchmarks/t3-live-latency.wctl) and prints
median and p90 per metric across runs (one run = one app launch = one journal session).

  perf-journal.py DIAGNOSTICS_DIR [--since EPOCH_SECONDS] [--json OUT]

DIAGNOSTICS_DIR is the app's `Library/Application Support/Diagnostics` folder:
  simulator  $(xcrun simctl get_app_container UDID com.swaymun.wonder data)/Library/Application Support/Diagnostics
  iPhone     xcrun devicectl device copy from --device UDID --domain-type appDataContainer \
               --domain-identifier com.swaymun.wonder --source "Library/Application Support/Diagnostics" --destination DIR
Content-free: operation names, durations, counts and memory only.
"""
import argparse
import json
import math
import sys
from pathlib import Path

# metric -> (operation, phase, how to fold one run's samples)
METRICS = {
    'launch to first frame, ms': ('perf.launch.firstFrame', 'flow', 'first'),
    'launch to Chats rows ready, ms': ('perf.launch.chatsReady', 'flow', 'first'),
    'Chats drawer tap to frame, ms': ('sidebar.open', 'readiness.proxy', 'first'),
    'Chats drawer tap to rows, ms': ('perf.sidebar.rows', 'flow', 'first'),
    'Chats rows listed at that open, count': ('perf.sidebar.rows', 'flow', 'firstcount'),
    'second drawer open in the pass: tap to frame, ms': ('sidebar.open', 'readiness.proxy', 'second'),
    'second drawer open in the pass: tap to rows, ms': ('perf.sidebar.rows', 'flow', 'second'),
    'Chats rows listed at the second open, count': ('perf.sidebar.rows', 'flow', 'secondcount'),
    'Settings tap to frame, ms': ('settings.open', 'readiness.proxy', 'first'),
    'open chat tap to frame, ms': ('chat.open', 'readiness.proxy', 'first'),
    'open chat tap to first rows, ms': ('perf.open.visible', 'flow', 'first'),
    'keystroke to frame, median ms': ('composer.type', 'readiness.proxy', 'median'),
    'keystroke to frame, worst ms': ('composer.type', 'readiness.proxy', 'max'),
    'send tap to message saved and ready to dispatch, ms': ('perf.send.prepared', 'flow', 'first'),
    'send tap to host receipt, ms': ('perf.send.posted', 'flow', 'first'),
    'send tap to first reply text, ms': ('perf.send.firstToken', 'flow', 'first'),
    'second send in the pass: tap to host receipt, ms': ('perf.send.posted', 'flow', 'second'),
    'second send in the pass: tap to first reply text, ms': ('perf.send.firstToken', 'flow', 'second'),
    'main-thread stall, worst ms': ('main.probe', 'sample', 'max'),
    'frame gaps over 1.5 frames, count': ('display.gap', 'sample', 'sumcount'),
    'frame gap, worst ms': ('display.gap', 'sample', 'max'),
    'projection publish, worst ms': ('projection', 'duration', 'max'),
    'chat list publish (main thread), median ms': ('t3.apply.shell', 'duration', 'median'),
    'chat list publish (main thread), worst ms': ('t3.apply.shell', 'duration', 'max'),
    'chat list publishes per run, count': ('t3.apply.shell', 'duration', 'n'),
    'open chat publish (main thread), median ms': ('t3.apply.threads', 'duration', 'median'),
    'open chat publish (main thread), worst ms': ('t3.apply.threads', 'duration', 'max'),
    'open chat publishes per run, count': ('t3.apply.threads', 'duration', 'n'),
}


def quantile(values, q):
    ordered = sorted(values)
    return ordered[min(len(ordered) - 1, max(0, math.ceil(q * len(ordered)) - 1))]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('directory')
    ap.add_argument('--since', type=float, default=0, help='only journal files written at or after this time')
    ap.add_argument('--json')
    args = ap.parse_args()
    sessions = {}
    for path in sorted(Path(args.directory).rglob('*.json'), key=lambda p: p.stat().st_mtime):
        if path.stat().st_mtime < args.since:
            continue
        try:
            batch = json.loads(path.read_text())
        except (OSError, ValueError):
            continue
        run = sessions.setdefault(batch['sessionId'], {'first': path.stat().st_mtime, 'events': [], 'device': batch.get('deviceModel'),
                                                       'os': batch.get('osVersion'), 'build': batch.get('build')})
        run['events'].extend(batch.get('events', []))
    runs = sorted(sessions.values(), key=lambda run: run['first'])
    # A run is a launch that got as far as opening a chat.
    runs = [run for run in runs if any(e['operation'] == 'perf.open.visible' for e in run['events'])]
    if not runs:
        print('no measured runs in', args.directory, file=sys.stderr)
        return 2
    table = {}
    for name, (operation, phase, fold) in METRICS.items():
        per_run = []
        for run in runs:
            events = sorted((e for e in run['events'] if e['operation'] == operation and e.get('phase') == phase), key=lambda e: e.get('elapsedMs', 0))
            if not events:
                continue
            values = [e.get('durationMs', 0) for e in events]
            if fold == 'first':
                per_run.append(values[0])
            elif fold == 'median':
                per_run.append(quantile(values, .5))
            elif fold == 'max':
                per_run.append(max(values))
            elif fold == 'second':
                if len(values) > 1:
                    per_run.append(values[1])
            elif fold == 'n':
                per_run.append(len(values))
            elif fold == 'firstcount':
                per_run.append(events[0].get('count', 0))
            elif fold == 'secondcount':
                if len(events) > 1:
                    per_run.append(events[1].get('count', 0))
            elif fold == 'sumcount':
                per_run.append(sum(e.get('count', 0) for e in events))
        if per_run:
            table[name] = {'median': round(quantile(per_run, .5), 1), 'p90': round(quantile(per_run, .9), 1), 'runs': len(per_run),
                           'samples': [round(v, 1) for v in per_run]}
    footprints = []
    for run in runs:
        values = [e.get('metrics', {}).get('physicalFootprintBytes', 0) for e in run['events'] if e['operation'] == 'memory']
        if values:
            footprints.append(max(values) / 2 ** 20)
    if footprints:
        table['memory footprint, peak MB'] = {'median': round(quantile(footprints, .5), 1), 'p90': round(quantile(footprints, .9), 1),
                                              'runs': len(footprints), 'samples': [round(v, 1) for v in footprints]}
    result = {'device': runs[-1]['device'], 'os': runs[-1]['os'], 'build': runs[-1]['build'], 'runs': len(runs), 'metrics': table}
    print(f"{result['device']} iOS {result['os']} build {result['build']}: {len(runs)} runs")
    print(f"{'metric':56} {'median':>9} {'p90':>9} {'n':>3}  samples")
    for name, row in table.items():
        print(f"{name:56} {row['median']:>9} {row['p90']:>9} {row['runs']:>3}  {row['samples']}")
    if args.json:
        Path(args.json).write_text(json.dumps(result, indent=2) + '\n')
    return 0


if __name__ == '__main__':
    sys.exit(main())
