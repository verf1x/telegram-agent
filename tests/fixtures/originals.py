"""Synthetic documents for the native Docker integration test."""
from pathlib import Path
from zipfile import ZipFile
from openpyxl import Workbook, load_workbook
from PIL import Image
from pypdf import PdfReader
from reportlab.pdfgen.canvas import Canvas
import sys
import random
import subprocess
from reportlab.lib.utils import ImageReader

mode, *paths = sys.argv[1:]
pdf, archive, book, text, photo = map(Path, paths)
if mode == "create":
    c = Canvas(str(pdf), pagesize=(1024, 1024))
    noise = Image.frombytes('RGB', (2048, 2048), random.Random(48).randbytes(2048 * 2048 * 3))
    c.drawImage(ImageReader(noise), 0, 0, 1024, 1024)
    c.showPage()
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
    # Measure an encoded 2048px page at the former 2x render scale.
    raster = subprocess.check_output(['pdftoppm', '-r', '144', '-singlefile', '-png', str(pdf)])
    assert raster.startswith(b'\x89PNG') and len(raster) > 6_000_000, len(raster)
    page = PdfReader(pdf).pages[1]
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
