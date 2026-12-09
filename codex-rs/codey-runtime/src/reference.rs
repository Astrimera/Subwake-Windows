use crate::{items, str_field};
use anyhow::{Context, Result, bail, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::Read;
use std::path::Path;
use zip::ZipArchive;

const WORKBOOK: &str = "CodeY_Model_Capability_v0.2.xlsx";

pub fn tool() -> Value {
    json!({"type":"function","name":"read_codey_reference",
        "description":"Read a bundled CodeY guide. For models (effort) or capabilities (1–10 scores), supply connected upstream model IDs.",
        "inputSchema":{"type":"object","properties":{"guide":{"type":"string","enum":["coordinator","global","models","capabilities"]},
            "model_ids":{"type":"array","items":{"type":"string"}}},"required":["guide"],"additionalProperties":false}})
}

pub fn read(project: &Path, args: &Value) -> (bool, String) {
    match read_reference(project, args) {
        Ok(result) => (true, result),
        Err(error) => (false, error.to_string()),
    }
}

fn read_reference(project: &Path, args: &Value) -> Result<String> {
    let guide = str_field(args, "guide");
    let file = match guide {
        "coordinator" => "coordinator-guide.md",
        "global" => "global-coordinator-guide.md",
        "models" => "model-and-reasoning.md",
        "capabilities" => WORKBOOK,
        _ => bail!("Select the coordinator, global, models, or capabilities guide."),
    };
    let path = project.join("desktop").join("references").join(file);
    let model_ids = items(&args["model_ids"]);
    if matches!(guide, "models" | "capabilities") {
        ensure!(
            !model_ids.is_empty() && model_ids.iter().all(Value::is_string),
            "Provide the upstream model IDs to look up."
        );
    }
    let wanted: Vec<_> = model_ids.iter().filter_map(Value::as_str).collect();
    if guide == "capabilities" {
        return capability_rows(&path, &wanted)
            .context("Could not read the CodeY capability workbook.");
    }
    let text = std::fs::read_to_string(path)
        .context("The installed CodeY reference could not be read.")?;
    if guide != "models" {
        return Ok(text);
    }
    let prefixes: Vec<_> = wanted.iter().map(|model| format!("| `{model}`")).collect();
    Ok(text
        .lines()
        .filter(|line| {
            !line.starts_with("| `") || prefixes.iter().any(|prefix| line.starts_with(prefix))
        })
        .collect::<Vec<_>>()
        .join("\n"))
}

#[derive(Deserialize)]
struct Workbook {
    sheets: Sheets,
}
#[derive(Deserialize)]
struct Sheets {
    #[serde(rename = "sheet", default)]
    entries: Vec<Sheet>,
}
#[derive(Deserialize)]
struct Sheet {
    #[serde(rename = "@name")]
    name: String,
    #[serde(rename = "@id")]
    id: String,
}
#[derive(Deserialize)]
struct Relationships {
    #[serde(rename = "Relationship", default)]
    entries: Vec<Relationship>,
}
#[derive(Deserialize)]
struct Relationship {
    #[serde(rename = "@Id")]
    id: String,
    #[serde(rename = "@Target")]
    target: String,
}
#[derive(Deserialize, Default)]
struct CellText {
    #[serde(default)]
    t: String,
    #[serde(default)]
    r: Vec<TextRun>,
}
#[derive(Deserialize)]
struct TextRun {
    #[serde(default)]
    t: String,
}
#[derive(Deserialize)]
struct Strings {
    #[serde(default)]
    si: Vec<CellText>,
}
#[derive(Deserialize)]
struct Worksheet {
    #[serde(rename = "sheetData")]
    data: SheetData,
}
#[derive(Deserialize)]
struct SheetData {
    #[serde(default)]
    row: Vec<SheetRow>,
}
#[derive(Deserialize)]
struct SheetRow {
    #[serde(default)]
    c: Vec<Cell>,
}
#[derive(Deserialize)]
struct Cell {
    #[serde(rename = "@r")]
    position: String,
    #[serde(rename = "@t", default)]
    kind: String,
    #[serde(default)]
    v: String,
    #[serde(rename = "is", default)]
    inline: CellText,
}

fn xml<T: serde::de::DeserializeOwned>(archive: &mut ZipArchive<File>, name: &str) -> Result<T> {
    let file = archive.by_name(name)?;
    ensure!(
        file.size() <= 4 * 1024 * 1024,
        "Oversized reference worksheet"
    );
    let mut text = String::new();
    file.take(4 * 1024 * 1024 + 1).read_to_string(&mut text)?;
    ensure!(
        text.len() <= 4 * 1024 * 1024,
        "Oversized reference worksheet"
    );
    Ok(quick_xml::de::from_str(&text)?)
}

fn text(value: CellText) -> String {
    let mut text = value.t;
    for run in value.r {
        text.push_str(&run.t);
    }
    text
}

fn capability_rows(path: &Path, ids: &[&str]) -> Result<String> {
    let mut archive = ZipArchive::new(File::open(path)?)?;
    let workbook: Workbook = xml(&mut archive, "xl/workbook.xml")?;
    let sheet = workbook
        .sheets
        .entries
        .into_iter()
        .find(|sheet| sheet.name == "模型评分")
        .context("Missing capability sheet")?;
    let relationships: Relationships = xml(&mut archive, "xl/_rels/workbook.xml.rels")?;
    let part = relationships
        .entries
        .into_iter()
        .find(|entry| entry.id == sheet.id)
        .context("Missing relationship")?
        .target;
    let part = part
        .strip_prefix('/')
        .map_or_else(|| format!("xl/{part}"), str::to_owned);
    ensure!(
        part.starts_with("xl/worksheets/")
            && !part.split('/').any(|value| value == ".." || value == "."),
        "Invalid relationship"
    );
    let shared: Vec<_> = if archive
        .file_names()
        .any(|name| name.is_ok_and(|name| name == "xl/sharedStrings.xml"))
    {
        xml::<Strings>(&mut archive, "xl/sharedStrings.xml")?
            .si
            .into_iter()
            .map(text)
            .collect()
    } else {
        Vec::new()
    };
    let worksheet: Worksheet = xml(&mut archive, &part)?;
    let mut rows = Vec::new();
    for row in worksheet.data.row {
        let mut values = HashMap::new();
        for cell in row.c {
            let field: String = cell
                .position
                .chars()
                .take_while(char::is_ascii_uppercase)
                .collect();
            let value = match cell.kind.as_str() {
                "inlineStr" => text(cell.inline),
                "s" if !cell.v.is_empty() => shared
                    .get(cell.v.parse::<usize>()?)
                    .context("Invalid shared string")?
                    .clone(),
                _ => cell.v,
            };
            values.insert(field, value.trim().to_owned());
        }
        rows.push(values);
    }
    let fields: Vec<_> = ('F'..='Y').map(|column| column.to_string()).collect();
    let header = rows
        .iter()
        .find(|row| row.get("C").is_some_and(|field| field == "上游模型 ID"))
        .context("Missing capability headers")?;
    let dimensions: Vec<_> = fields
        .iter()
        .map(|field| header.get(field).map_or("", String::as_str))
        .collect();
    ensure!(
        dimensions.iter().all(|field| !field.is_empty())
            && dimensions.iter().collect::<HashSet<_>>().len() == fields.len(),
        "Missing or repeated capability dimensions"
    );
    let mut models = Vec::new();
    let mut seen = HashSet::new();
    for model in ids.iter().filter(|id| seen.insert(**id)) {
        let mut results = rows
            .iter()
            .filter(|row| row.get("C").is_some_and(|id| id == model));
        let Some(result) = results.next() else {
            continue;
        };
        ensure!(results.next().is_none(), "Repeated requested model ID");
        let mut scores = serde_json::Map::new();
        for (field, dimension) in fields.iter().zip(&dimensions) {
            let value = result.get(field).map_or("", String::as_str);
            let score = match value {
                "" | "?" | "待核验" => Value::Null,
                "–" | "—" | "-" | "不支持" => json!("unsupported"),
                number => {
                    let score = number.parse::<f64>()?;
                    ensure!(
                        (1.0..=10.0).contains(&score) && score.fract() == 0.0,
                        "Capability scores must be integers from 1 to 10"
                    );
                    json!(score as u8)
                }
            };
            scores.insert((*dimension).into(), score);
        }
        models.push(json!({"provider_model_id":model,"confidence":result.get("E").filter(|value| !value.is_empty()),"scores":scores}));
    }
    Ok(json!({"source":WORKBOOK,"scale":"1–10",
        "status":"Provisional ratings. Null means unverified. Unsupported means the input is unsupported on the reference route.",
        "models":models,"not_found":ids.iter().filter(|id| !models.iter().any(|model| model["provider_model_id"].as_str()==Some(id))).collect::<Vec<_>>()}).to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_bundled_capability_sheet() -> Result<()> {
        let project = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let result = read_reference(
            &project,
            &json!({"guide":"capabilities","model_ids":["gpt-6.1-sol"]}),
        )?;
        let value: Value = serde_json::from_str(&result)?;
        assert_eq!(value["source"], WORKBOOK);
        assert!(value["models"].is_array());
        Ok(())
    }
}
