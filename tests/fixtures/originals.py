"""Synthetic documents for the native Docker integration test."""
from pathlib import Path
from zipfile import ZipFile
from openpyxl import Workbook, load_workbook
from PIL import Image
from pypdf import PdfReader
from reportlab.pdfgen.canvas import Canvas
import sys

mode, *paths = sys.argv[1:]
pdf, archive, book, text, photo = map(Path, paths)
if mode == "create":
    c = Canvas(str(pdf), pagesize=(2000, 1500))
    c.drawString(72, 72, 'formula: x=42')
    c.save()
    with ZipFile(archive, 'w') as z:
        z.writestr('entry', 'archived')
    w = Workbook()
    w.active['B2'] = '=40+2'
    w.active['B2'].number_format = '0.00'
    w.save(book)
    text.write_text('a' * 500001 + 'END')
    Image.new('RGB', (200, 8000), 'red').save(photo)
else:
    page = PdfReader(pdf).pages[0]
    assert page.mediabox.width * page.mediabox.height * 3 > 6000000
    assert 'x=42' in page.extract_text()
    assert ZipFile(archive).read('entry') == b'archived'
    assert text.read_text()[500001:] == 'END'
    w = load_workbook(book)
    w.active['A1'] = 'edited'
    w.save('edited.xlsx')
    cell = load_workbook('edited.xlsx').active['B2']
    assert cell.value == '=40+2' and cell.number_format == '0.00'
    im = Image.open(photo)
    assert im.size == (200, 8000)
    im.crop((0, 0, 200, 200)).save('detail.png')
