#!/usr/bin/env python3
"""Validate preserved requirements and proof references without touching services."""
import csv
import hashlib
import json
import sys
from pathlib import Path
from zipfile import ZipFile
import xml.etree.ElementTree as E

ROOT = Path(__file__).resolve().parent
REPO = ROOT.parent.parent
NS = {'w': 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'}

def require(condition, message):
    if not condition:
        raise ValueError(message)

def validate():
    d = json.loads((ROOT / 'requirements.json').read_text())
    for name, info in d['sources'].items():
        raw = (ROOT / 'sources' / name).read_bytes()
        require(len(raw) == info['bytes'] and hashlib.sha256(raw).hexdigest() == info['sha256'], f'Source changed: {name}')
    rows = list(csv.DictReader((ROOT / 'sources/Business-Management-Implementation-Backlog.csv').open(encoding='utf-8-sig', newline='')))
    expected = {r['ID']: r for r in rows}
    require(len(expected) == len(rows) == 52, 'Original backlog must have exactly52 unique IDs')
    items = {r['id']: r for r in d['items']}
    require(len(items) == len(d['items']) == 56, 'Register must have56 unique IDs')
    require(set(items) == set(expected) | {f'INS-{n:02d}' for n in range(1, 5)}, 'Missing or unexpected backlog ID')
    for key, row in expected.items():
        require(items[key]['source_row'] == row, f'Original CSV requirement lost: {key}')
    for key, row in items.items():
        require(all(dep in items for dep in row['dependencies']), f'Unknown dependency: {key}')
        require(row['owner'] and row['gap'], f'Missing accountability/gap: {key}')
        for code in row['code']:
            require(not Path(code).is_absolute() and '..' not in Path(code).parts and (REPO / code).is_file(), f'Unresolved code reference: {key}/{code}')
        require(row['production_acceptance'] != 'passed' or d['production_authorized'], f'Unapproved production claim: {key}')
        for field in ['tests', 'review', 'api_schema_events']:
            require(isinstance(row[field], list), f'Invalid evidence collection: {key}/{field}')
        for test in row['tests']:
            require(not Path(test).is_absolute() and '..' not in Path(test).parts and (REPO / test).is_file(), f'Unresolved test reference: {key}/{test}')
    children = {r['id']: r for r in d['subtasks']}
    require(len(children) == len(d['subtasks']), 'Duplicate child task ID')
    for key, child in children.items():
        require(child['parents'] and child['code'] and child['tests'], f'Child evidence missing: {key}')
        for parent in child['parents']:
            require(parent in items, f'Unknown child parent: {key}/{parent}')
            for field in ['code', 'tests', 'api_schema_events']:
                require(set(child[field]) <= set(items[parent][field]), f'Child references lost: {key}/{parent}/{field}')
            require(child in items[parent]['review'], f'Child review lost: {key}/{parent}')
    source = {}
    with ZipFile(ROOT / 'sources/Business-Management-Completion-Plan.docx') as z:
        body = E.fromstring(z.read('word/document.xml')).find('w:body', NS)
        for n, el in enumerate(body):
            if el.tag.endswith('}p'):
                text = ''.join(el.itertext())
                if text.strip():
                    source[f'PLAN-P{n:03d}'] = text
            elif el.tag.endswith('}tbl'):
                for ri, row in enumerate(el.findall('w:tr', NS)):
                    for ci, cell in enumerate(row.findall('w:tc', NS)):
                        source[f'PLAN-T{n:03d}-R{ri:02d}-C{ci:02d}'] = ' / '.join(''.join(p.itertext()) for p in cell.findall('w:p', NS))
    with ZipFile(ROOT / 'sources/Business-Management-Completion-Plan.docx') as z:
        for name in ['word/header1.xml', 'word/footer1.xml']:
            if name not in z.namelist():
                continue
            for i, node in enumerate(E.fromstring(z.read(name)).findall('.//w:p', NS)):
                text = ''.join(node.itertext())
                if text.strip():
                    source[f'PLAN-{Path(name).stem}-P{i:03d}'] = text
    actual = {r['id']: r for r in d['plan_requirements']}
    require(len(actual) == len(d['plan_requirements']) and set(actual) == set(source), 'Plan paragraph/table-cell coverage lost')
    for key, text in source.items():
        r = actual[key]
        require(r['text'] == text, f'Plan text altered: {key}')
        require(r['items'] and all(i in items for i in r['items']), f'Plan mapping missing: {key}')
        for field in ['code', 'tests', 'api_schema_events']:
            expected_refs = {path for parent in r['items'] for path in items[parent][field]}
            require(set(r[field]) == expected_refs, f'Plan evidence drift: {key}/{field}')
    status = list(csv.DictReader((ROOT / 'requirement-status.csv').open(newline='')))
    require(len(status) == 56 and [r['ID'] for r in status] == list(items), 'Status CSV IDs/order drift')
    for row in status:
        item = items[row['ID']]
        require(row['Engineering state'] == item['engineering_state'] and row['Code'] == '; '.join(item['code']) and json.loads(row['Tests']) == item['tests'] and json.loads(row['Independent review']) == item['review'], f'Status CSV evidence drift: {row["ID"]}')
    print(f'PASS: {len(expected)} original rows +4 INS; {len(source)} plan paragraphs/table cells; original source hashes and code paths preserved.')

if __name__ == '__main__':
    try:
        validate()
    except (ValueError, KeyError, OSError) as exc:
        print(f'FAIL: {exc}', file=sys.stderr)
        sys.exit(1)
