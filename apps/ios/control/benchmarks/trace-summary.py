#!/usr/bin/env python3
"""Main-thread costs from a Time Profiler trace's exported samples.

  xcrun xctrace export --input RUN.trace --xpath '/trace-toc/run[@number="1"]/data/table[@schema="time-profile"]' > samples.xml
  trace-summary.py samples.xml [--window FROM TO] [--top N] [--app Wonder,Wonder.debug.dylib]

Prints the main thread's busy milliseconds per trace second (to find the step of interest), then, inside --window
(trace seconds; the whole trace by default): where the time went by kind of work (each sample counted once, by the
first kind its stack matches from the leaf up), the app view whose body or layout each sample was nearest to, the
busiest frames inclusive of their callees (app code first, then every binary), the frames the samples ended in, and
the time per binary. Symbol names only; no app content.
"""
import argparse
import collections
import sys
import xml.etree.ElementTree as ET


# kind of work -> a frame matches when its binary or name contains one of these
KINDS = [
    ('test harness reading the screen (XCTest accessibility snapshot)', ('AXRuntime', 'UIAccessibility', 'AccessibilityUtilities', 'XCTAutomationSupport')),
    ('Swift type metadata and conformance lookup', ('swift_getGenericMetadata', 'swift_conformsToProtocol', 'swift_getTypeByMangledName',
                                                    '__swift_instantiateConcreteTypeFromMangledName', 'swift_getWitnessTable', 'swift_checkMetadataState',
                                                    'GenericCacheEntry', 'swift_getAssociatedTypeWitness', 'swift_getCanonicalPrespecializedGenericMetadata')),
    ('text measuring and drawing', ('CoreText', 'TextKit', 'UIFoundation', 'NSAttributedString', 'ResolvedStyledText', 'CTLine', 'CTFrame')),
    ('layout (sizeThatFits, placeSubviews)', ('sizeThatFits', 'placeSubviews', 'LayoutComputer', 'LayoutEngine', 'explicitAlignment', 'StackLayout')),
    ('app view bodies', ('body.getter', 'body(content:)')),
    ('SwiftUI graph update (AttributeGraph)', ('AttributeGraph',)),
    ('SwiftUI display list and rendering', ('DisplayList', 'QuartzCore', 'CoreGraphics', 'RenderBox', 'CA::')),
    ('UIKit collection and scroll views', ('UICollectionView', 'UIScrollView', 'UITableView')),
    ('JSON and storage', ('JSONDecoder', 'JSONEncoder', 'JSONSerialization', 'sqlite', 'NSKeyedArchiver', 'libsqlite3')),
    ('networking and crypto', ('CFNetwork', 'Network', 'CryptoKit', 'libcorecrypto', 'boringssl')),
]


def kind_of(frames, app):
    for name, binary in frames:
        for kind, needles in KINDS:
            if kind == 'app view bodies' and binary not in app:
                continue
            if any(needle in name or needle == binary for needle in needles):
                return kind
    return 'app code (other)' if any(binary in app for _, binary in frames[:-3]) else 'other system work'


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('samples')
    ap.add_argument('--window', nargs=2, type=float, metavar=('FROM', 'TO'))
    ap.add_argument('--top', type=int, default=40)
    ap.add_argument('--app', default='Wonder,Wonder.debug.dylib,WonderPairing')
    args = ap.parse_args()
    app = set(args.app.split(','))
    ids = {}

    def resolve(element):
        ref = element.get('ref')
        return ids[ref] if ref is not None else element

    inclusive, leaf, binaries = collections.Counter(), collections.Counter(), collections.Counter()
    kinds, views = collections.Counter(), collections.Counter()
    per_second, threads = collections.Counter(), collections.Counter()
    main_total = window_total = 0.0
    for _, row in ET.iterparse(args.samples):
        if row.tag != 'row':
            continue
        for element in row.iter():
            if element.get('id') is not None:
                ids[element.get('id')] = element
        weight = int(resolve(row.find('weight')).text) / 1e6
        trace = row.find('tagged-backtrace')
        if trace is None:
            trace = row.find('backtrace')
        if trace is None:
            continue
        frames = []
        for frame in resolve(trace).iter('frame'):
            frame = resolve(frame)
            binary = frame.find('binary')
            frames.append((frame.get('name') or '?', resolve(binary).get('name') if binary is not None else '?'))
        is_main = any(name in ('UIApplicationMain', 'static WonderApp.$main()') for name, _ in frames)
        threads[(resolve(row.find('thread')).get('fmt'), is_main)] += weight
        if not is_main:
            continue
        main_total += weight
        at = int(resolve(row.find('sample-time')).text) / 1e9
        per_second[int(at)] += weight
        if args.window and not args.window[0] <= at < args.window[1]:
            continue
        window_total += weight
        kinds[kind_of(frames, app)] += weight
        nearest = next((name for name, binary in frames if binary in app and name != 'main'
                        and ('body.getter' in name or 'body(content:)' in name or 'placeSubviews' in name or 'sizeThatFits' in name
                             or 'updateUIView' in name or 'makeUIView' in name)), None)
        if nearest and not any(binary in ('AXRuntime', 'UIAccessibility') for _, binary in frames):
            views[nearest] += weight
        leaf[frames[0]] += weight
        binaries[frames[0][1]] += weight
        for frame in set(frames):
            inclusive[frame] += weight
    if not per_second:
        print('no main-thread samples', file=sys.stderr)
        return 2
    print(f'main thread: {round(main_total)} ms in the trace; {round(window_total)} ms in the window '
          f'{args.window if args.window else "(whole trace)"}')
    print('main busy ms per trace second:', ' '.join(str(round(per_second.get(k, 0))) for k in range(max(per_second) + 1)))
    print('--- by kind of work (ms; each sample once)')
    for kind, ms in kinds.most_common():
        print(f'{round(ms):6} {kind}')
    print('--- nearest app view body or layout on the stack (ms; test-harness samples left out)')
    for name, ms in views.most_common(args.top):
        print(f'{round(ms):6} {name[:200]}')
    print(f'--- top inclusive, app code (ms)')
    shown = 0
    for (name, binary), ms in inclusive.most_common():
        if binary in app:
            print(f'{round(ms):6} {name[:200]}')
            shown += 1
            if shown >= args.top:
                break
    print(f'--- top inclusive, every binary (ms)')
    for (name, binary), ms in inclusive.most_common(args.top):
        print(f'{round(ms):6} {binary}  {name[:170]}')
    print('--- top leaf (ms)')
    for (name, binary), ms in leaf.most_common(args.top):
        print(f'{round(ms):6} {binary}  {name[:170]}')
    print('--- by binary of the leaf (ms)')
    for binary, ms in binaries.most_common(15):
        print(f'{round(ms):6} {binary}')
    print('--- threads (ms)')
    for (thread, is_main), ms in threads.most_common(8):
        print(f'{round(ms):6} {thread} {"main" if is_main else ""}')
    return 0


if __name__ == '__main__':
    sys.exit(main())
