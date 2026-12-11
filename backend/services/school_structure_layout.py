"""Sheets layout for the school directory snapshot."""
from collections import defaultdict
import re
from textwrap import wrap


def _rgb(value):
    return {key: int(value[index:index + 2], 16) / 255
            for key, index in zip(("red", "green", "blue"), (1, 3, 5))}


def teacher_color(value):
    return value if re.fullmatch(r"#[\da-fA-F]{6}", value or "") else None


def teacher_runs(lines):
    offset = 0
    runs = []
    for line, color in lines:
        rgb = _rgb(teacher_color(color) or "#233647")
        runs.append({"startIndex": offset, "format": {
            "bold": True, "foregroundColorStyle": {"rgbColor": {key: value * 0.55 for key, value in rgb.items()}},
        }})
        offset += len(line.encode("utf-16-le")) // 2 + 1
    return runs


def _contrast(background):
    rgb = _rgb(background)
    linear = {key: value / 12.92 if value <= 0.04045 else ((value + 0.055) / 1.055) ** 2.4
              for key, value in rgb.items()}
    luminance = 0.2126 * linear["red"] + 0.7152 * linear["green"] + 0.0722 * linear["blue"]
    return "#FFFFFF" if luminance < 0.179 else "#000000"


def _cell(value, style):
    cell_format = {
        "backgroundColorStyle": {"rgbColor": _rgb(style["background"])},
        "textFormat": {"foregroundColorStyle": {"rgbColor": _rgb(style["foreground"])},
                       "bold": style["bold"], "fontFamily": "Arial", "fontSize": style["font_size"]},
        "verticalAlignment": "TOP" if style.get("top") else "MIDDLE",
        "horizontalAlignment": "CENTER" if style.get("center") or type(value) is int else "LEFT",
        "wrapStrategy": "WRAP",
    }
    # Write all ordinary strings explicitly so names cannot become formulas.
    result = {"userEnteredValue": {"numberValue": value} if type(value) is int else {"stringValue": value or ""},
              "userEnteredFormat": cell_format}
    if style.get("right_border"):
        cell_format["borders"] = {"right": {"style": "SOLID_MEDIUM",
                                             "colorStyle": {"rgbColor": _rgb("#ADBFC9")}}}
    if runs := style.get("runs"):
        result["textFormatRuns"] = runs
    return result


def sheet(title, rows, *, widths, accent="#116A65", freezes=(1, 0), merges=(),
          band_rows=(), subheader_rows=(), colors=None, text_runs=None, highlights=None,
          row_palette=None, border_columns=(), stripes=True, pad_rows=True):
    """Build styled full rectangular grids and optional publisher-managed merges."""
    width = len(widths)
    merged_widths = {(span["startRowIndex"], span["startColumnIndex"]):
                     sum(widths[span["startColumnIndex"]:span["endColumnIndex"]]) for span in merges}
    accent_rows = set(band_rows) | ({0} if freezes[0] else set())
    subheaders = set(subheader_rows)
    palette, border_columns = row_palette or {}, set(border_columns)
    colors, text_runs, highlights = colors or {}, text_runs or {}, highlights or {}
    grid, row_heights = [], []
    for row_index, row in enumerate(rows):
        if len(row) > width:
            raise ValueError(f"{title} row exceeds column widths")
        cells, line_count = [], 1
        values = [*row, *[""] * (width - len(row))] if pad_rows else row
        for column, value in enumerate(values):
            coords = row_index, column
            striped = "#EEF4F6" if stripes and row_index % 2 == 0 else "#FFFFFF"
            style = {"background": striped, "foreground": "#233647", "bold": False, "font_size": 10}
            if row_index in accent_rows:
                style.update(background=accent, foreground="#FFFFFF", bold=True, font_size=11)
            elif row_index in subheaders:
                style.update(background="#DDE9EF", foreground="#24394B", bold=True)
            if customized := palette.get(row_index):
                style.update(background=customized[0], foreground=customized[1], bold=True)
            style["right_border"] = column in border_columns
            if color := teacher_color(colors.get(coords)):
                style.update(background=color, foreground=_contrast(color), bold=True)
            style.update(highlights.get(coords) or {})
            style["runs"] = text_runs.get(coords)
            cells.append(_cell(value, style))
            usable_width = merged_widths.get(coords, widths[column])
            text_width = max(4, (usable_width - 12) // 7)
            line_count = max(line_count, sum(max(1, len(wrap(line, width=text_width))) for line in str(value or "").split("\n")))
        grid.append({"values": cells})
        row_heights.append({"pixelSize": max(30 if row_index in accent_rows else 26, 12 + 15 * line_count)})
    result = {
        "properties": {"title": title, "tabColorStyle": {"rgbColor": _rgb(accent)},
                       "gridProperties": {"rowCount": max(2, len(rows)), "columnCount": width,
                                          "frozenRowCount": freezes[0], "frozenColumnCount": freezes[1],
                                          "hideGridlines": True}},
        "data": [{"rowData": grid, "columnMetadata": [{"pixelSize": size} for size in widths],
                  "rowMetadata": row_heights}],
    }
    if merges:
        result["merges"] = list(merges)
    return result


def _merge(row, start, end):
    return {"startRowIndex": row, "endRowIndex": row + 1, "startColumnIndex": start, "endColumnIndex": end}


def summary_sheet(counts, timestamp):
    return sheet("Сводка", [
        ["Структура школы · My Island"],
        ["Снимок на", f"{timestamp:%d.%m.%Y %H:%M} МСК"],
        ["Классы", counts["classes"], "Учебные группы", counts["groups"]],
        ["Ученики", counts["students"], "Учителя", counts["teachers"]],
        ["Предметы", counts["subjects"], "Выборы экзамена или профиля", counts["exam_selections"]],
        ["Данные из справочника My Island"],
        ["Составы классов, учебных групп, назначения учителей и выбор экзаменов хранятся отдельно."],
    ], widths=(190, 160, 290, 95), merges=(_merge(0, 0, 4), _merge(5, 0, 4), _merge(6, 0, 4)),
        subheader_rows=(5,))


def classes_sheet(rosters):
    if not rosters:
        return sheet("Классы", [["Классы"], ["Нет подтверждённых классов"]], widths=(245,), accent="#214D68")
    titles = []
    for class_name, pupils in rosters:
        titles.extend(["№", f"{class_name} · {len(pupils)}"])
    rows = [titles]
    for index in range(max(1, max(len(pupils) for _, pupils in rosters))):
        row = []
        for _, pupils in rosters:
            if index < len(pupils):
                row.extend([index + 1, pupils[index]])
            else:
                row.extend(["", "Нет учеников" if index == 0 and not pupils else ""])
        rows.append(row)
    return sheet("Классы", rows, widths=(34, 156) * len(rosters), accent="#214D68", stripes=False,
                 row_palette={0: ("#FFFFFF", "#1D3445")}, border_columns=range(2 * len(rosters)))


def groups_sheet(blocks):
    if not blocks:
        return sheet("Группы", [["Учебные группы"], ["Нет подтверждённых групп"]], widths=(280,), accent="#634880")
    by_subject = defaultdict(lambda: defaultdict(list))
    for subject, grade, title, scope, teachers, pupils in blocks:
        by_subject[subject][grade].append((title, scope, teachers, pupils))
    max_parallel = max(len(groups) for grades in by_subject.values() for groups in grades.values())
    widths = (34, 156, 80, 154) * max_parallel
    rows, band_rows, subheaders, merges = [], [], [], []
    text_runs, highlights, palette = {}, {}, {}
    for subject, grades in sorted(by_subject.items(), key=lambda entry: entry[0].casefold()):
        band_rows.append(len(rows))
        palette[len(rows)] = ("#FFF2CC", "#2B3540")
        subject_width = max(len(groups) for groups in grades.values()) * 4
        merges.append(_merge(len(rows), 0, subject_width))
        rows.append([subject, *([""] * (subject_width - 1))])
        for grade, groups in sorted(grades.items(), key=lambda entry: (not entry[0], entry[0])):
            subheaders.append(len(rows))
            palette[len(rows)] = ("#E06666", "#283039")
            section_width = len(groups) * 4
            merges.append(_merge(len(rows), 0, section_width))
            grade_label = f"{grade} параллель" if grade else "Группы без указанной параллели"
            rows.append([grade_label, *([""] * (section_width - 1))])
            headings, scopes = [], []
            for index, (title, scope, _, pupils) in enumerate(groups):
                offset = index * 4
                merges.extend((_merge(len(rows), offset, offset + 4), _merge(len(rows) + 1, offset, offset + 3)))
                headings.extend([title, "", "", ""])
                scopes.extend([scope, "", "", f"Учеников: {len(pupils)}"])
            subheaders.extend((len(rows), len(rows) + 2))
            palette[len(rows)] = ("#EA9999", "#283039")
            rows.extend([headings, scopes, ["№", "Ученик", "Класс", "Назначения"] * len(groups)])
            group_depth = max(1, *(len(pupils) for _, _, _, pupils in groups))
            first_pupil_row = len(rows)
            for group_index, (_, _, teachers, _) in enumerate(groups):
                coords = first_pupil_row, group_index * 4 + 3
                if group_depth > 1:
                    merges.append({**_merge(first_pupil_row, coords[1], coords[1] + 1),
                                   "endRowIndex": first_pupil_row + group_depth})
                highlights[coords] = {"background": "#EDF3F5", "top": True}
                if teachers:
                    text_runs[coords] = teacher_runs(teachers)
            for index in range(group_depth):
                row = []
                for _, _, teachers, pupils in groups:
                    name, class_name = pupils[index] if index < len(pupils) else ("", "")
                    assignment_panel = ""
                    if index == 0:
                        name = name or "Нет учеников"
                        assignment_panel = "\n".join(label for label, _ in teachers) or "Нет назначения"
                    row.extend([index + 1 if index < len(pupils) else "", name, class_name, assignment_panel])
                rows.append(row)
            rows.append([])
    return sheet("Группы", rows[:-1], widths=widths, accent="#634880", freezes=(0, 0),
                 merges=merges, band_rows=band_rows, subheader_rows=subheaders, text_runs=text_runs, highlights=highlights,
                 row_palette=palette, border_columns=range(3, len(widths), 4), pad_rows=False)


def exams_sheet(matrices, selections_available):
    maximum_subjects = max(1, *(len(subjects) for _, subjects, _ in matrices))
    widths = (204, 100, *(114,) * maximum_subjects)
    description = "☑ — подтверждённый выбор. Пустая ячейка — нет данных. Профиль ЕГЭ не означает регистрацию на экзамен."
    if not selections_available:
        description = "Данные о выборе из справочника недоступны. Показаны подтверждённые профильные группы."
    rows = [["Экзамены", "", description]]
    band_rows, header_rows = [], []
    highlights = {}
    for exam, subjects, pupils in matrices:
        start = len(rows)
        band_rows.append(start)
        rows.extend([[exam, "", "Нет подтверждённых предметов" if not subjects else ""],
                     ["Ученик", "Класс", *subjects]])
        header_rows.append(start + 1)
        for name, class_name, marks in pupils:
            row_index = len(rows)
            rows.append([name, class_name, *marks])
            for offset, mark in enumerate(marks, start=2):
                if mark:
                    highlights[row_index, offset] = {
                        "background": "#DEF0E5", "foreground": "#18583A", "bold": True, "center": True,
                    }
        if not pupils:
            rows.append(["Нет учеников"])
        rows.append([])
    merges = [_merge(0, 2, len(widths))] if maximum_subjects > 1 else []
    palette = {row: ("#6FA8DC", "#19324A") for row in [0, *header_rows]}
    return sheet("Экзамены", rows[:-1], widths=widths, accent="#1F604B", freezes=(1, 2),
                 merges=merges, band_rows=band_rows, subheader_rows=header_rows, highlights=highlights,
                 row_palette=palette, border_columns=(1,))
