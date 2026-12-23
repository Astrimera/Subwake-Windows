use super::{ask, user};
use crate::error::{Fault, Result};
use crate::provider::{ContextFile, RegistryReply};
use std::collections::HashMap;

const COLORS: [(&str, &str); 4] = [
    (
        "RED",
        "iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKklEQVR4nGN4yMlJU8QwasGoBaMWjFowasGoBaMWjFowasGoBaMWDBULAIWnzC7bnFsnAAAAAElFTkSuQmCC",
    ),
    (
        "GREEN",
        "iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKklEQVR4nGPgOSFHU8QwasGoBaMWjFowasGoBaMWjFowasGoBaMWDBULAJwDyC7rsZsjAAAAAElFTkSuQmCC",
    ),
    (
        "BLUE",
        "iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKklEQVR4nGMQlntOU8QwasGoBaMWjFowasGoBaMWjFowasGoBaMWDBULAEncYD0s/UMVAAAAAElFTkSuQmCC",
    ),
    (
        "YELLOW",
        "iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKklEQVR4nO3NQQkAAAgEsKti/1zm0BQ+hMH+y3SdikAgEAgEAoFAIPgSLKMRFHkpjp8pAAAAAElFTkSuQmCC",
    ),
];

pub(super) async fn vision(client: &reqwest::Client, selected: &RegistryReply) -> Result<()> {
    let nonce = uuid::Uuid::new_v4();
    let first = usize::from(nonce.as_bytes()[0]) % 4;
    let second = (first + 1 + usize::from(nonce.as_bytes()[1]) % 3) % 4;
    let (first_name, first_data) = COLORS[first];
    let (second_name, second_data) = COLORS[second];
    let parts = [("picture-a", first_data), ("picture-b", second_data)];
    let files: HashMap<_, _> = parts
        .into_iter()
        .map(|(id, data)| {
            (
                id.to_owned(),
                ContextFile {
                    name: format!("{id}.png"),
                    media_type: "image/png".into(),
                    image: Some(format!("data:image/png;base64,{data}")),
                    source_task: None,
                    same_image_as: None,
                },
            )
        })
        .collect();
    let input=[user("Identify the colors of the two solid tiles in the order shown. Use only RED, GREEN, BLUE, or YELLOW, separated by a space.".into(),
        vec!["picture-a".into(),"picture-b".into()])];
    let reply = ask(client, selected, &input, &files, &[], None).await?;
    let colors: Vec<_> = reply
        .text
        .split(|ch: char| !ch.is_ascii_alphabetic())
        .filter(|text| !text.is_empty())
        .map(str::to_ascii_uppercase)
        .collect();
    if colors != [first_name, second_name] {
        return Err(Fault::upstream(
            "provider did not identify the synthetic images",
        ));
    }
    Ok(())
}
