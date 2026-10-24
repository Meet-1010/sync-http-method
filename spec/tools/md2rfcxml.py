#!/usr/bin/env python3
"""Converts spec/SYNC-method-draft.md to RFC XML v3 (RFC 7991) for xml2rfc.

The Markdown uses a small subset: numbered headings, paragraphs, "-" and "1."
lists, pipe tables, fenced code blocks, `code`, **strong**, *emphasis*,
[text](url) links and [REF] citations. References to this document's own
sections ("Section 4.7") become cross-references, so that numbering stays right
when xml2rfc moves the references to the back matter.

    python3 spec/tools/md2rfcxml.py spec/SYNC-method-draft.md spec/draft-chauhan-http-sync-00.xml
"""

import re
import sys
from datetime import date
from html import escape

DOC_NAME = 'draft-chauhan-http-sync-00'
AUTHOR = {'fullname': 'Meet Chauhan', 'initials': 'M.', 'surname': 'Chauhan', 'email': 'meetsc04@gmail.com'}

# References that are not RFCs (RFCs are included from the IETF bibliography).
OTHER_REFS = {
    'BRAID': ('Braid-HTTP: Synchronization for HTTP', ['M. Toomim', 'G. Little', 'R. Walker', 'B. Bellomy', 'J. Gentle'], '2023', [('Internet-Draft', 'draft-toomim-httpbis-braid-http-04')], None),
    'BRAID-VERSIONS': ('HTTP Resource Versioning', ['M. Toomim'], '2024', [('Internet-Draft', 'draft-toomim-httpbis-versions-04')], None),
    'BRAID-MUX': ('Multiplexing', ['Braid project'], None, [], 'https://braid.org/protocol/multiplexing'),
    'MERCURE': ('The Mercure Protocol', ['K. Dunglas'], '2024', [('Internet-Draft', 'draft-dunglas-mercure-08')], None),
    'EVENTS-QUERY': ('HTTP Events Query', ['R. Gupta'], '2024', [('Internet-Draft', 'draft-gupta-httpapi-events-query-03')], None),
    'IDEMPOTENCY': ('The Idempotency-Key HTTP Header Field', ['J. Jena', 'S. Dalal'], '2025', [('Internet-Draft', 'draft-ietf-httpapi-idempotency-key-header')], None),
    'HTML': ('HTML Living Standard', ['WHATWG'], None, [], 'https://html.spec.whatwg.org/multipage/server-sent-events.html'),
    'FETCH': ('Fetch Standard', ['WHATWG'], None, [], 'https://fetch.spec.whatwg.org/'),
}


def anchor(number):
    """An anchor from a section number ("4.7") or an appendix letter ("Appendix A")."""
    return 'app-' + number[-1].lower() if number.startswith('Appendix') else 'sec-' + number.replace('.', '-')


def parse(md):
    """Front matter, then a list of blocks: (kind, data)."""
    m = re.match(r'---\n(.*?)\n---\n', md, re.S)
    front = dict(line.split(': ', 1) for line in m.group(1).splitlines()) if m else {}
    body = md[m.end():] if m else md
    lines = body.split('\n')
    blocks = []
    i = 0
    while i < len(lines):
        line = lines[i]
        if not line.strip() or line.strip() == '---':
            i += 1
            continue
        if line.startswith('```'):
            lang = line[3:].strip()
            j = i + 1
            while not lines[j].startswith('```'):
                j += 1
            blocks.append(('code', (lang, '\n'.join(lines[i + 1:j]))))
            i = j + 1
            continue
        h = re.match(r'^(#{1,4}) (.*)$', line)
        if h:
            blocks.append(('heading', (len(h.group(1)), h.group(2).strip())))
            i += 1
            continue
        if line.startswith('|'):
            rows = []
            while i < len(lines) and lines[i].startswith('|'):
                rows.append(lines[i])
                i += 1
            cells = [[c.strip() for c in r.strip().strip('|').split('|')] for r in rows]
            blocks.append(('table', (cells[0], cells[2:])))
            continue
        if re.match(r'^- ', line) or re.match(r'^\d+\. ', line):
            ordered = bool(re.match(r'^\d+\. ', line))
            items = []
            while i < len(lines) and (re.match(r'^- ', lines[i]) or re.match(r'^\d+\. ', lines[i])):
                items.append(re.sub(r'^(- |\d+\. )', '', lines[i]))
                i += 1
            blocks.append(('list', (ordered, items)))
            continue
        para = [line]
        i += 1
        while i < len(lines) and lines[i].strip() and not re.match(r'^(#|```|\||- |\d+\. )', lines[i]):
            para.append(lines[i])
            i += 1
        blocks.append(('para', ' '.join(para)))
    return front, blocks


def section_numbers(blocks):
    """Maps "4.7" to the anchor of this document's section 4.7."""
    out = {}
    for kind, data in blocks:
        if kind == 'heading':
            m = re.match(r'^(\d+(?:\.\d+)*)\. (.*)$', data[1])
            if m:
                out[m.group(1)] = anchor(m.group(1))
            a = re.match(r'^Appendix ([A-Z])\. (.*)$', data[1])
            if a:
                out['Appendix ' + a.group(1)] = anchor('Appendix ' + a.group(1))
    return out


def inline(text, sections):
    """Inline Markdown to XML. Code spans are protected first."""
    codes = []

    def keep(m):
        codes.append(m.group(1))
        return f'\x00{len(codes) - 1}\x00'

    text = re.sub(r'`([^`]+)`', keep, text)
    text = escape(text, quote=False)
    text = re.sub(r'\[([^\]]+)\]\((https?://[^)]+)\)', lambda m: f'<eref target="{m.group(2)}">{m.group(1)}</eref>', text)
    # Own sections: "Section 4.7", "Sections 4.12 and 7.1", but not "Section 2.5 of [RFC...]"
    # or "[RFC9110], Section 13".
    def own(m):
        word, nums, rest = m.group(1), m.group(2), m.group(3)
        if rest.startswith(' of ['):
            return m.group(0)
        parts = re.split(r'(, | and )', nums)
        if not all(p in sections for p in parts[::2]):
            return m.group(0)
        return ''.join(f'<xref target="{sections[p]}"/>' if k % 2 == 0 else p for k, p in enumerate(parts)) + rest
    text = re.sub(r'(?<!\], )(Sections?) (\d+(?:\.\d+)*(?:(?:, | and )\d+(?:\.\d+)*)*)((?: of \[)?)', own, text)
    text = re.sub(r'(?<!\], )Appendix ([A-Z])\b', lambda m: f'<xref target="{sections["Appendix " + m.group(1)]}"/>' if 'Appendix ' + m.group(1) in sections else m.group(0), text)
    text = re.sub(r'\[([A-Z][A-Z0-9-]+)\]', lambda m: f'<xref target="{m.group(1)}"/>', text)
    text = re.sub(r'\*\*([^*]+)\*\*', r'<strong>\1</strong>', text)
    text = re.sub(r'(?<![*\w])\*([^*\s][^*]*?)\*(?![*\w])', r'<em>\1</em>', text)
    text = re.sub(r'\x00(\d+)\x00', lambda m: f'<tt>{escape(codes[int(m.group(1))], quote=False)}</tt>', text)
    return text


def reference_entries(blocks):
    """The keys of the normative and informative references, in order."""
    refs = {'normative': [], 'informative': []}
    current = None
    for kind, data in blocks:
        if kind == 'heading':
            title = data[1]
            current = 'normative' if 'Normative References' in title else 'informative' if 'Informative References' in title else None
        elif kind == 'list' and current:
            for item in data[1]:
                key = re.match(r'^\[([A-Z][A-Z0-9-]+)\]', item).group(1)
                refs[current].append(key)
    return refs


def reference_xml(key):
    m = re.match(r'^RFC(\d+)$', key)
    if m:
        return f'<xi:include href="https://bib.ietf.org/public/rfc/bibxml/reference.RFC.{int(m.group(1)):04d}.xml"/>'
    title, authors, year, series, target = OTHER_REFS[key]
    out = [f'<reference anchor="{key}"' + (f' target="{target}"' if target else '') + '>', '<front>', f'<title>{escape(title)}</title>']
    for a in authors:
        if ' ' in a and a[1] == '.':
            initials, surname = a.split(' ', 1)
            out.append(f'<author initials="{initials}" surname="{escape(surname)}" fullname="{escape(a)}"/>')
        else:
            out.append(f'<author><organization>{escape(a)}</organization></author>')
    out.append(f'<date year="{year}"/>' if year else '<date/>')
    out.append('</front>')
    for name, value in series:
        out.append(f'<seriesInfo name="{name}" value="{value}"/>')
    out.append('</reference>')
    return '\n'.join(out)


def convert(md):
    front, blocks = parse(md)
    sections = section_numbers(blocks)
    refs = reference_entries(blocks)
    middle, back = [], []
    abstract = []
    stack = []  # open section levels
    target = None
    in_refs = False
    out = None

    def close_to(level):
        while stack and stack[-1] >= level:
            out.append('</section>')
            stack.pop()

    for kind, data in blocks:
        if kind == 'heading':
            level, title = data
            if level == 1:
                continue
            if title == 'Abstract':
                target = 'abstract'
                continue
            num = re.match(r'^(\d+(?:\.\d+)*)\. (.*)$', title)
            app = re.match(r'^Appendix ([A-Z])\. (.*)$', title)
            name = num.group(2) if num else app.group(2) if app else title
            if level == 2:
                if out is not None:
                    close_to(2)
                in_refs = name == 'References'
                if in_refs:
                    target = 'refs'
                    continue
                out = back if app else middle
                target = 'body'
            if in_refs:
                continue
            close_to(level)
            key = num.group(1) if num else f'Appendix {app.group(1)}' if app else None
            attr = f' anchor="{anchor(key)}"' if key else ''
            out.append(f'<section{attr} numbered="true"><name>{inline(name, sections)}</name>')
            stack.append(level)
            continue
        if target == 'refs':
            continue
        sink = abstract if target == 'abstract' else out
        if kind == 'para':
            sink.append(f'<t>{inline(data, sections)}</t>')
        elif kind == 'list':
            ordered, items = data
            tag = 'ol' if ordered else 'ul'
            sink.append(f'<{tag}>' + ''.join(f'<li>{inline(it, sections)}</li>' for it in items) + f'</{tag}>')
        elif kind == 'table':
            head, rows = data
            t = ['<table>', '<thead><tr>' + ''.join(f'<th>{inline(c, sections)}</th>' for c in head) + '</tr></thead>', '<tbody>']
            for r in rows:
                t.append('<tr>' + ''.join(f'<td>{inline(c, sections)}</td>' for c in r) + '</tr>')
            t.append('</tbody></table>')
            sink.append('\n'.join(t))
        elif kind == 'code':
            lang, code = data
            attr = f' type="{lang}"' if lang else ''
            sink.append(f'<sourcecode{attr}><![CDATA[\n{code}\n]]></sourcecode>')
    out = back
    close_to(2)
    # The middle's sections were closed when the back matter started.

    today = date.today()
    title = front.get('Title', 'SYNC')
    xml = [
        '<?xml version="1.0" encoding="utf-8"?>',
        f'<rfc xmlns:xi="http://www.w3.org/2001/XInclude" version="3" category="std" docName="{DOC_NAME}" ipr="trust200902" submissionType="IETF" consensus="true" tocInclude="true" sortRefs="true" symRefs="true">',
        '<front>',
        f'<title abbrev="{escape(front.get("Abbrev", "SYNC"))}">{escape(title)}</title>',
        f'<seriesInfo name="Internet-Draft" value="{DOC_NAME}"/>',
        f'<author fullname="{AUTHOR["fullname"]}" initials="{AUTHOR["initials"]}" surname="{AUTHOR["surname"]}"><address><email>{AUTHOR["email"]}</email></address></author>',
        f'<date year="{today.year}" month="{today.strftime("%B")}" day="{today.day}"/>',
        '<area>Web and Internet Transport</area>',
        '<keyword>HTTP</keyword><keyword>QUERY</keyword><keyword>synchronization</keyword><keyword>caching</keyword><keyword>delta</keyword>',
        '<abstract>', *abstract, '</abstract>',
        '</front>',
        '<middle>', *middle, '</middle>',
        '<back>',
        '<references><name>References</name>',
        '<references><name>Normative References</name>', *[reference_xml(k) for k in refs['normative']], '</references>',
        '<references><name>Informative References</name>', *[reference_xml(k) for k in refs['informative']], '</references>',
        '</references>',
        *back,
        '</back>',
        '</rfc>',
    ]
    return '\n'.join(xml) + '\n'


if __name__ == '__main__':
    src, dst = sys.argv[1], sys.argv[2]
    with open(src, encoding='utf-8') as f:
        md = f.read()
    with open(dst, 'w', encoding='utf-8') as f:
        f.write(convert(md))
