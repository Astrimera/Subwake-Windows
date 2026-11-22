"""Read selected capability vectors from the installed CodeY scoring workbook."""

import json
import posixpath
import re
import xml.etree.ElementTree as ET
from zipfile import BadZipFile, ZipFile


WORKBOOK_NAME = "CodeY_Model_Capability_v0.2.xlsx"
SCORE_COLUMNS = tuple("FGHIJKLMNOPQRSTUVWXY")
SHEET_NAME = "模型评分"
RELATIONSHIP_ID = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id"


def _xml(archive, name):
    info = archive.getinfo(name)
    if info.file_size > 4 * 1024 * 1024:
        raise ValueError("Oversized reference worksheet")
    return ET.fromstring(archive.read(info))


def _text(element):
    return "".join(part.text or "" for part in element.iterfind(".//{*}t"))


def _rows(path):
    with ZipFile(path) as archive:
        workbook = _xml(archive, "xl/workbook.xml")
        sheet = next((sheet for sheet in workbook.findall("./{*}sheets/{*}sheet")
                      if sheet.get("name") == SHEET_NAME), None)
        if sheet is None:
            raise ValueError("Missing capability sheet")
        relationships = _xml(archive, "xl/_rels/workbook.xml.rels")
        target = next((entry.get("Target") for entry in relationships
                       if entry.get("Id") == sheet.get(RELATIONSHIP_ID)), None)
        if not target:
            raise ValueError("Missing capability sheet relationship")
        part = target.lstrip("/") if target.startswith("/") else posixpath.normpath("xl/" + target)
        if not part.startswith("xl/worksheets/"):
            raise ValueError("Invalid capability sheet relationship")
        try:
            strings = [_text(node) for node in _xml(archive, "xl/sharedStrings.xml").findall("{*}si")]
        except KeyError:
            strings = []
        for row in _xml(archive, part).findall("./{*}sheetData/{*}row"):
            values = {}
            for cell in row.findall("{*}c"):
                column = re.match(r"[A-Z]+", cell.get("r", ""))
                if not column:
                    continue
                if cell.get("t") == "inlineStr":
                    value = _text(cell)
                else:
                    value = cell.findtext("{*}v") or ""
                    if cell.get("t") == "s" and value:
                        value = strings[int(value)]
                values[column.group()] = value.strip()
            yield values


def _score(value):
    if value in ("", "?", "待核验"):
        return None
    if value in ("–", "—", "-", "不支持"):
        return "unsupported"
    if re.fullmatch(r"(?:[1-9]|10)(?:\.0+)?", value):
        return int(value.split(".")[0])
    raise ValueError("Capability scores must be integers from 1 to 10")


def read_capabilities(path, model_ids):
    wanted = list(dict.fromkeys(model_ids))
    found = {}
    try:
        rows = _rows(path)
        header = next((row for row in rows if row.get("C") == "上游模型 ID"), None)
        if not header:
            raise ValueError("Missing capability headers")
        dimensions = [header.get(column, "") for column in SCORE_COLUMNS]
        if any(not name for name in dimensions) or len(set(dimensions)) != len(dimensions):
            raise ValueError("Missing or repeated capability dimensions")
        for row in rows:
            identifier = row.get("C")
            if identifier not in wanted:
                continue
            if identifier in found:
                raise ValueError("Repeated requested model ID")
            found[identifier] = {
                "provider_model_id": identifier,
                "confidence": row.get("E") or None,
                "scores": {name: _score(row.get(column, "")) for column, name in zip(SCORE_COLUMNS, dimensions)},
            }
    except (OSError, BadZipFile, ET.ParseError, IndexError, KeyError, ValueError) as error:
        detail = str(error) if type(error) is ValueError else "Check that the workbook is saved and readable."
        return False, "Could not read the CodeY capability workbook. " + detail

    return True, json.dumps({
        "source": WORKBOOK_NAME,
        "scale": "1–10",
        "status": "Provisional ratings. Null means unverified. Unsupported means the input is unsupported on the reference route.",
        "models": [found[identifier] for identifier in wanted if identifier in found],
        "not_found": [identifier for identifier in wanted if identifier not in found],
    }, ensure_ascii=False)
