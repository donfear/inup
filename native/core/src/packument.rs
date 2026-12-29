//! Streaming packument parse, abbreviated or full document: only the `versions` keys, their
//! `deprecated` / `engines`, the `latest` tag, `modified` and the publish times of those versions
//! are materialized; everything else is skipped.
//! One pass over the text: it has megabytes, and hardly any of it is kept.

use std::borrow::Cow;
use std::collections::HashMap;
use std::fmt;

use serde::de::{self, DeserializeSeed, Deserializer, IgnoredAny, MapAccess, SeqAccess, Visitor};
use serde::Deserialize;
use serde_json::value::RawValue;

use crate::semver::{is_strict_triple, Version};
use crate::{Error, Note, Parsed, PublishTimes};

/// `versions` in document order: (version key, what is kept of its manifest).
type Entries<'a> = Vec<(Cow<'a, str>, Manifest<'a>)>;

/// What is kept of the root document.
#[derive(Default)]
struct Packument<'a> {
  versions: Entries<'a>,
  dist_tags: Option<&'a RawValue>,
  modified: Option<&'a RawValue>,
  time: Option<&'a RawValue>,
}

/// Port of `parseVersions(raw)` from src/shared/versions.ts.
pub fn parse_versions(bytes: &[u8]) -> Result<Parsed, Error> {
  // Buffer#toString('utf8') replaces invalid sequences the same way.
  let text = String::from_utf8_lossy(bytes);
  let mut de = serde_json::Deserializer::from_str(&text);
  let packument = de.deserialize_any(PackumentVisitor).map_err(json_error)?;
  de.end().map_err(json_error)?;

  let mut stable = Vec::new();
  let mut prerelease = Vec::new();
  for (key, manifest) in &packument.versions {
    let Some(version) = Version::parse(key) else {
      continue;
    };
    if version.is_prerelease() {
      prerelease.push((version, key.as_ref(), *manifest));
    } else if is_strict_triple(key) {
      stable.push((version, key.as_ref(), *manifest));
    }
  }
  // Stable sorts, descending: Array#sort(semver.rcompare) keeps ties in order.
  stable.sort_by(|a, b| b.0.compare(&a.0));
  prerelease.sort_by(|a, b| b.0.compare(&a.0));

  let latest = stable.first().or(prerelease.first());
  let runnable = if stable.is_empty() {
    &prerelease
  } else {
    &stable
  };
  Ok(Parsed {
    latest_version: latest.map_or("unknown", |(_, key, _)| key).to_owned(),
    all_versions: stable.iter().map(|(_, key, _)| (*key).to_owned()).collect(),
    prerelease_versions: prerelease
      .iter()
      .map(|(_, key, _)| (*key).to_owned())
      .collect(),
    latest_tag: latest_tag(&packument),
    deprecations: collect_notes(stable.iter().chain(&prerelease), |m| {
      m.deprecated.and_then(normalize_deprecated)
    }),
    engines: collect_notes(runnable.iter(), |m| {
      m.engines.and_then(extract_engines_node)
    }),
    // Kept when it is a string, whatever it says.
    modified: packument
      .modified
      .and_then(|raw| serde_json::from_str(raw.get()).ok()),
    publish_times: packument
      .time
      .and_then(|raw| publish_times(raw, stable.iter().chain(&prerelease))),
  })
}

/// The entries of `time` for the listed versions, those that are strings. None when there is none:
/// to the release-age cooldown an empty map and no publish times are the same.
fn publish_times<'t, 'v: 't>(
  time: &RawValue,
  versions: impl Iterator<Item = &'t (Version<'v>, &'v str, Manifest<'v>)>,
) -> Option<PublishTimes> {
  if !time.get().starts_with('{') {
    return None;
  }
  // A repeated key: the last one wins, as in JSON.parse.
  let times: HashMap<Text<'_>, &RawValue> = serde_json::from_str(time.get()).ok()?;
  let collected: Vec<(String, String)> = versions
    .filter_map(|(_, key, _)| {
      let raw = times.get(&Text(Cow::Borrowed(key.as_bytes())))?.get();
      if !raw.starts_with('"') {
        return None;
      }
      let text = Text::deserialize(&mut serde_json::Deserializer::from_str(raw)).ok()?;
      Some((
        (*key).to_owned(),
        String::from_utf8_lossy(&text.0).into_owned(),
      ))
    })
    .collect();
  (!collected.is_empty()).then_some(PublishTimes(collected))
}

/// A JSON string as bytes, which also takes an escape that is half a surrogate pair: JSON.parse
/// does, and one in `time` must not cost a package its other publish times.
#[derive(PartialEq, Eq, Hash)]
struct Text<'a>(Cow<'a, [u8]>);

impl<'de> Deserialize<'de> for Text<'de> {
  fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
    struct TextVisitor;
    impl<'de> Visitor<'de> for TextVisitor {
      type Value = Text<'de>;
      fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("a string")
      }
      fn visit_borrowed_bytes<E>(self, v: &'de [u8]) -> Result<Self::Value, E> {
        Ok(Text(Cow::Borrowed(v)))
      }
      fn visit_bytes<E>(self, v: &[u8]) -> Result<Self::Value, E> {
        Ok(Text(Cow::Owned(v.to_vec())))
      }
    }
    deserializer.deserialize_bytes(TextVisitor)
  }
}

/// `dist-tags.latest`, when it names a published version.
fn latest_tag(packument: &Packument<'_>) -> Option<String> {
  let tags: HashMap<Cow<'_, str>, &RawValue> =
    serde_json::from_str(packument.dist_tags?.get()).ok()?;
  let tag: String = serde_json::from_str(tags.get("latest")?.get()).ok()?;
  let is_published = packument.versions.iter().any(|(key, _)| *key == tag);
  (is_published && Version::parse(&tag).is_some()).then_some(tag)
}

/// collectNotes from src/shared/versions.ts: each text once, with the places of
/// its versions.
fn collect_notes<'a>(
  versions: impl Iterator<Item = &'a (Version<'a>, &'a str, Manifest<'a>)>,
  text_of: impl Fn(&Manifest<'a>) -> Option<String>,
) -> Option<Vec<Note>> {
  let mut notes: Vec<Note> = Vec::new();
  let mut slot_of: HashMap<String, usize> = HashMap::new();
  for (place, (_, _, manifest)) in (0..).zip(versions) {
    let Some(text) = text_of(manifest) else {
      continue;
    };
    let slot = *slot_of.entry(text).or_insert_with_key(|text| {
      notes.push(Note {
        text: text.clone(),
        runs: Vec::new(),
      });
      notes.len() - 1
    });
    match notes[slot].runs.last_mut() {
      Some([_, to]) if *to == place => *to += 1,
      _ => notes[slot].runs.push([place, place + 1]),
    }
  }
  (!notes.is_empty()).then_some(notes)
}

fn json_error(e: serde_json::Error) -> Error {
  Error(format!("invalid packument JSON: {e}"))
}

/// The two fields of a manifest that count, unparsed.
#[derive(Clone, Copy, Default)]
struct Manifest<'a> {
  deprecated: Option<&'a RawValue>,
  engines: Option<&'a RawValue>,
}

/// normalizeDeprecatedMessage from src/shared/manifest.ts.
fn normalize_deprecated(raw: &RawValue) -> Option<String> {
  match raw.get() {
    "true" => Some("This version is deprecated.".to_owned()),
    json => non_blank_string(json),
  }
}

/// extractEnginesNode from src/shared/manifest.ts.
fn extract_engines_node(raw: &RawValue) -> Option<String> {
  #[derive(Deserialize)]
  struct Engines<'a> {
    #[serde(borrow, default)]
    node: Option<&'a RawValue>,
  }
  if !raw.get().starts_with('{') {
    return None;
  }
  let engines: Engines = serde_json::from_str(raw.get()).ok()?;
  non_blank_string(engines.node?.get())
}

/// A JSON string value whose String#trim() is non-empty.
fn non_blank_string(json: &str) -> Option<String> {
  if !json.starts_with('"') {
    return None;
  }
  let value: String = serde_json::from_str(json).ok()?;
  value.chars().any(|c| !is_js_whitespace(c)).then_some(value)
}

/// What String#trim strips: ECMAScript WhiteSpace + LineTerminator. Differs
/// from char::is_whitespace (U+0085 is not JS whitespace, U+FEFF is).
pub(crate) fn is_js_whitespace(c: char) -> bool {
  matches!(
    c,
    '\t' | '\n' | '\u{B}' | '\u{C}' | '\r' | ' ' | '\u{A0}' | '\u{1680}' | '\u{2000}'
      ..='\u{200A}' | '\u{2028}' | '\u{2029}' | '\u{202F}' | '\u{205F}' | '\u{3000}' | '\u{FEFF}'
  )
}

// --- serde plumbing ------------------------------------------------------------

/// Visits of non-objects yield nothing, the way `data.versions || {}` plus
/// Object.keys treats primitives and arrays.
macro_rules! non_object_is_empty {
  () => {
    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
      while seq.next_element::<IgnoredAny>()?.is_some() {}
      Ok(Default::default())
    }
    fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
      Ok(Default::default())
    }
    fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
      Ok(Default::default())
    }
    fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
      Ok(Default::default())
    }
    fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
      Ok(Default::default())
    }
    fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
      Ok(Default::default())
    }
    fn visit_unit<E>(self) -> Result<Self::Value, E> {
      Ok(Default::default())
    }
  };
}

/// A map key that borrows from the input unless it contains escapes.
struct Key<'a>(Cow<'a, str>);

impl<'de> de::Deserialize<'de> for Key<'de> {
  fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
    struct KeyVisitor;
    impl<'de> Visitor<'de> for KeyVisitor {
      type Value = Key<'de>;
      fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("a string key")
      }
      fn visit_borrowed_str<E>(self, v: &'de str) -> Result<Self::Value, E> {
        Ok(Key(Cow::Borrowed(v)))
      }
      fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
        Ok(Key(Cow::Owned(v.to_owned())))
      }
    }
    deserializer.deserialize_str(KeyVisitor)
  }
}

/// The root document: keep `versions`, `dist-tags`, `modified` and `time`, skip every other field.
struct PackumentVisitor;

impl<'de> Visitor<'de> for PackumentVisitor {
  type Value = Packument<'de>;
  fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
    f.write_str("a packument")
  }
  fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
    let mut packument = Packument::default();
    while let Some(Key(key)) = map.next_key::<Key<'de>>()? {
      // A repeated root key: the last one wins, as in JSON.parse.
      match key.as_ref() {
        "versions" => packument.versions = map.next_value_seed(VersionEntries)?,
        "dist-tags" => packument.dist_tags = Some(map.next_value()?),
        "modified" => packument.modified = Some(map.next_value()?),
        "time" => packument.time = Some(map.next_value()?),
        _ => {
          map.next_value::<IgnoredAny>()?;
        }
      }
    }
    Ok(packument)
  }
  non_object_is_empty!();
}

impl<'de> Deserialize<'de> for Manifest<'de> {
  fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
    deserializer.deserialize_any(ManifestVisitor)
  }
}

/// One manifest: `null` and everything else that is no object has no fields.
struct ManifestVisitor;

impl<'de> Visitor<'de> for ManifestVisitor {
  type Value = Manifest<'de>;
  fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
    f.write_str("a manifest")
  }
  fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
    let mut manifest = Manifest::default();
    while let Some(Key(key)) = map.next_key::<Key<'de>>()? {
      match key.as_ref() {
        "deprecated" => manifest.deprecated = Some(map.next_value()?),
        "engines" => manifest.engines = Some(map.next_value()?),
        _ => {
          map.next_value::<IgnoredAny>()?;
        }
      }
    }
    Ok(manifest)
  }
  non_object_is_empty!();
}

/// The `versions` value: its entries in order.
struct VersionEntries;

impl<'de> DeserializeSeed<'de> for VersionEntries {
  type Value = Entries<'de>;
  fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
    deserializer.deserialize_any(self)
  }
}

impl<'de> Visitor<'de> for VersionEntries {
  type Value = Entries<'de>;
  fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
    f.write_str("a versions object")
  }
  fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
    let mut entries: Entries<'de> = Vec::with_capacity(map.size_hint().unwrap_or(64));
    while let Some(Key(key)) = map.next_key::<Key<'de>>()? {
      entries.push((key, map.next_value()?));
    }
    Ok(dedupe_keys(entries))
  }
  non_object_is_empty!();
}

/// JSON.parse keeps a duplicate key at its first position with its last value.
/// Registries never send duplicates, so the rebuild only runs when one exists.
fn dedupe_keys(entries: Entries<'_>) -> Entries<'_> {
  let mut seen: HashMap<&str, ()> = HashMap::with_capacity(entries.len());
  if entries
    .iter()
    .all(|(key, _)| seen.insert(key, ()).is_none())
  {
    return entries;
  }
  let mut slot_of: HashMap<&str, usize> = HashMap::with_capacity(entries.len());
  let mut deduped: Entries<'_> = Vec::with_capacity(entries.len());
  for (key, value) in &entries {
    match slot_of.get(key.as_ref()) {
      Some(&slot) => deduped[slot].1 = *value,
      None => {
        slot_of.insert(key, deduped.len());
        deduped.push((key.clone(), *value));
      }
    }
  }
  deduped
}

#[cfg(test)]
mod tests {
  use super::*;

  fn parse(json: &str) -> Parsed {
    parse_versions(json.as_bytes()).unwrap()
  }

  #[test]
  fn splits_stable_and_prerelease_sorted_descending() {
    let p = parse(
      r#"{"name":"x","dist-tags":{"latest":"1.10.0"},"versions":{
        "1.0.0":{},"2.0.0-beta.1":{},"1.10.0":{},"1.2.0":{},
        "2.0.0-beta.10":{},"2.0.0-alpha":{},"1.0.0+build":{},"not-a-version":{}
      }}"#,
    );
    assert_eq!(p.all_versions, ["1.10.0", "1.2.0", "1.0.0"]);
    assert_eq!(
      p.prerelease_versions,
      ["2.0.0-beta.10", "2.0.0-beta.1", "2.0.0-alpha"]
    );
    assert_eq!(p.latest_version, "1.10.0");
  }

  #[test]
  fn latest_falls_back_to_prerelease_then_unknown() {
    let only_prereleases = parse(r#"{"versions":{"1.0.0-rc.1":{},"1.0.0-rc.2":{}}}"#);
    assert_eq!(only_prereleases.latest_version, "1.0.0-rc.2");

    let empty = [
      r#"{"versions":{}}"#,
      r#"{"name":"x"}"#,
      r#"{"versions":null}"#,
    ];
    let non_objects = [
      r#"{"versions":[1]}"#,
      r#"{"versions":"1.0.0"}"#,
      "[]",
      "3",
      "true",
    ];
    for json in empty.iter().chain(&non_objects) {
      let p = parse(json);
      assert_eq!(p.latest_version, "unknown", "{json}");
      assert!(p.all_versions.is_empty() && p.prerelease_versions.is_empty());
    }
  }

  /// (text, runs) of each note.
  fn notes(notes: &Option<Vec<Note>>) -> Vec<(&str, &[[u32; 2]])> {
    notes
      .iter()
      .flatten()
      .map(|note| (note.text.as_str(), note.runs.as_slice()))
      .collect()
  }

  #[test]
  fn groups_the_notes_of_every_version_by_text() {
    let p = parse(
      r#"{"versions":{
        "1.0.0":{"deprecated":"use 2.x","engines":{"node":">=14"}},
        "1.1.0":{"deprecated":"use 2.x","engines":{"node":">=14"}},
        "2.0.0":{"deprecated":"  ","engines":{"node":"\n"}},
        "2.1.0":{"deprecated":false,"engines":["node"]},
        "2.2.0":null,
        "2.3.0":{"deprecated":"use \"y\" 😀","engines":{"node":">=18"}},
        "2.4.0":{"deprecated":"use 2.x"},
        "3.0.0-beta.1":{"deprecated":true,"engines":{"node":">=20"}},
        "not-a-version":{"deprecated":"x","engines":{"node":"x"}}
      }}"#,
    );
    assert_eq!(
      notes(&p.deprecations),
      [
        ("use 2.x", &[[0, 1], [5, 7]][..]),
        ("use \"y\" \u{1F600}", &[[1, 2]]),
        ("This version is deprecated.", &[[7, 8]]),
      ]
    );
    assert_eq!(
      notes(&p.engines),
      [(">=18", &[[1, 2]][..]), (">=14", &[[5, 7]])]
    );

    let none = parse(r#"{"versions":{"1.0.0":{}}}"#);
    assert_eq!((none.deprecations, none.engines), (None, None));
    let prerelease = parse(r#"{"versions":{"1.0.0-rc.1":{"engines":{"node":">=22"}}}}"#);
    assert_eq!(notes(&prerelease.engines), [(">=22", &[[0, 1]][..])]);
  }

  #[test]
  fn leaves_out_stable_versions_that_semver_cannot_read() {
    let p = parse(
      r#"{"versions":{
        "010.0.0":{},"2.00.0":{},"1.0.9007199254740992":{},"1.0.9007199254740991":{},"0.0.0":{}
      }}"#,
    );
    assert_eq!(p.all_versions, ["1.0.9007199254740991", "0.0.0"]);
    assert_eq!(p.latest_version, "1.0.9007199254740991");
    assert_eq!(
      parse(r#"{"versions":{"01.0.0":{}}}"#).latest_version,
      "unknown"
    );
  }

  #[test]
  fn a_manifest_can_be_anything() {
    let p = parse(
      r#"{"versions":{
        "1.0.0":null,"1.0.1":true,"1.0.2":1,"1.0.3":-1,"1.0.4":1.5,"1.0.5":"x","1.0.6":[{"deprecated":"x"}],
        "1.0.7":{"dist":{"deprecated":"x","engines":{"node":"x"}},"deprecated":"y"}
      }}"#,
    );
    assert_eq!(p.all_versions.len(), 8);
    assert_eq!(notes(&p.deprecations), [("y", &[[0, 1]][..])]);
    assert_eq!(p.engines, None);
  }

  #[test]
  fn has_the_latest_tag_when_it_names_a_published_version() {
    let tagged = |tags: &str| {
      parse(&format!(
        r#"{{"dist-tags":{tags},"versions":{{"1.0.0":{{}},"2.0.0-rc.1":{{}},"newest":{{}}}}}}"#
      ))
      .latest_tag
    };
    assert_eq!(tagged(r#"{"latest":"1.0.0"}"#).as_deref(), Some("1.0.0"));
    assert_eq!(
      tagged(r#"{"next":"1.0.0","latest":"9.9.9","latest":"2.0.0-rc.1"}"#).as_deref(),
      Some("2.0.0-rc.1")
    );
    for tags in [
      r#"{"latest":"9.9.9"}"#,
      r#"{"latest":"newest"}"#,
      r#"{"latest":""}"#,
      r#"{"latest":1}"#,
      r#"{"latest":null}"#,
      r#"{"next":"1.0.0"}"#,
      "{}",
      "null",
      r#""latest""#,
      r#"["1.0.0"]"#,
    ] {
      assert_eq!(tagged(tags), None, "{tags}");
    }
    assert_eq!(parse(r#"{"versions":{"1.0.0":{}}}"#).latest_tag, None);
  }

  #[test]
  fn has_the_last_change_when_it_is_text() {
    let changed = |modified: &str| parse(&format!(r#"{{"modified":{modified}}}"#)).modified;
    assert_eq!(changed(r#""2026-01-02""#).as_deref(), Some("2026-01-02"));
    for other in ["null", "1", "true", "{}", "[]"] {
      assert_eq!(changed(other), None, "{other}");
    }
    assert_eq!(parse(r#"{"versions":{}}"#).modified, None);
  }

  #[test]
  fn has_the_publish_times_of_the_listed_versions_that_are_text() {
    let times = |time: &str| {
      parse(&format!(
        r#"{{"time":{time},"versions":{{"1.0.0":{{}},"2.0.0":{{}},"3.0.0-rc.1":{{}},"nope":{{}}}}}}"#
      ))
      .publish_times
      .map(|times| times.0)
    };
    let pair = |a: &str, b: &str| (a.to_owned(), b.to_owned());
    assert_eq!(
      times(r#"{"created":"c","3.0.0-rc.1":"r","1.0.0":"x","nope":"n","1.0.0":"a","2.0.0":"b"}"#),
      Some(vec![
        pair("2.0.0", "b"),
        pair("1.0.0", "a"),
        pair("3.0.0-rc.1", "r")
      ])
    );
    // A later value that is no text takes the version out, and half a surrogate pair stays in.
    assert_eq!(
      times(r#"{"1.0.0":"a","1.0.0":1,"2.0.0":"\ud800","3.0.0-rc.1":null,"\ud800":"x"}"#)
        .map(|times| times.len()),
      Some(1)
    );
    for none in [
      "null",
      "1",
      "true",
      r#""1.0.0""#,
      r#"["a"]"#,
      "{}",
      r#"{"created":"c"}"#,
      r#"{"1.0.0":{}}"#,
    ] {
      assert_eq!(times(none), None, "{none}");
    }
  }

  #[test]
  fn duplicate_keys_keep_first_position_and_last_value() {
    let p =
      parse(r#"{"versions":{"1.0.0":{"deprecated":"a"},"0.9.0":{},"1.0.0":{"deprecated":"b"}}}"#);
    assert_eq!(p.all_versions, ["1.0.0", "0.9.0"]);
    assert_eq!(notes(&p.deprecations), [("b", &[[0, 1]][..])]);
  }

  #[test]
  fn escaped_keys_are_unescaped() {
    let p = parse(r#"{"versions":{"1.0.0-alpha":{}}}"#);
    assert_eq!(p.prerelease_versions, ["1.0.0-alpha"]);
  }

  #[test]
  fn rejects_invalid_json() {
    for json in ["", "{", r#"{"versions":{"1.0.0":}}"#, "{} trailing"] {
      assert!(parse_versions(json.as_bytes()).is_err(), "{json}");
    }
  }

  #[test]
  fn js_whitespace_matches_string_trim() {
    assert!(is_js_whitespace('\u{FEFF}'));
    assert!(!is_js_whitespace('\u{85}'));
  }
}
