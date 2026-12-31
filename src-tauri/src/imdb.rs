use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    sync::OnceLock,
    time::Duration,
};

#[derive(Debug, Serialize, Deserialize)]
pub struct CastMember {
    pub name: String,
    pub role: String,
    pub headshot_url: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct TrailerStream {
    pub url: String,
    pub mime_type: String,
    pub definition: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct MovieDetails {
    pub title: String,
    pub imdb_id: String,
    pub poster_url: Option<String>,
    pub banner_url: Option<String>,
    pub trailer_streams: Vec<TrailerStream>,
    pub plot: Option<String>,
    pub rating: Option<f64>,
    pub genres: Vec<String>,
    pub directors: Vec<String>,
    pub full_cast: Vec<CastMember>,
    pub cast: String,
    pub year: i32,
}

#[derive(Deserialize)]
struct ImdbImage {
    #[serde(rename = "imageUrl")]
    image_url: String,
}

#[derive(Deserialize)]
struct ImdbItem {
    pub id: String,
    pub l: String,
    pub s: Option<String>,
    pub y: Option<i32>,
    pub i: Option<ImdbImage>,
    pub q: Option<String>,
}

#[derive(Deserialize)]
struct ImdbResponse {
    pub d: Vec<ImdbItem>,
}

// The suggestion endpoint reports the kind of thing as free text: "feature"
// for films, but "TV series" (two words) for shows. An earlier version of this
// filter looked for "tvSeries", which the API never returns, so every series
// was rejected here and the search silently fell through to an unrelated film.
fn is_wanted_kind(kind: Option<&str>) -> bool {
    match kind {
        None => true,
        Some(kind) => matches!(
            kind.trim().to_ascii_lowercase().as_str(),
            "feature"
                | "tv series"
                | "tv mini-series"
                | "tv movie"
                | "tv special"
                | "short"
        ),
    }
}

/// Cinemeta splits its metadata by kind and 404s on the wrong path.
fn cinemeta_kind(kind: Option<&str>) -> &'static str {
    match kind.map(|k| k.trim().to_ascii_lowercase()) {
        Some(k) if k.starts_with("tv ") || k == "tv series" => "series",
        _ => "movie",
    }
}

const TITLE_STOPWORDS: [&str; 15] = [
    "the", "a", "an", "of", "and", "in", "on", "for", "to", "with", "at", "by", "from", "or", "vs",
];

fn title_tokens(value: &str) -> Vec<String> {
    // Apostrophes are dropped rather than treated as separators so "Don't"
    // and a filename's "Dont" compare as the same token.
    let cleaned: String = value
        .chars()
        .filter(|c| *c != '\'' && *c != '\u{2019}')
        .collect();
    cleaned
        .to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|token| !token.is_empty() && !TITLE_STOPWORDS.contains(token))
        .map(str::to_string)
        .collect()
}

fn kind_matches_hint(kind: Option<&str>, hint: Option<&str>) -> bool {
    if !is_wanted_kind(kind) {
        return false;
    }
    let Some(hint) = hint else {
        return true;
    };
    let normalized_kind = kind.unwrap_or("").trim().to_ascii_lowercase();
    match hint.trim().to_ascii_lowercase().as_str() {
        "tv" | "series" => normalized_kind.starts_with("tv "),
        "movie" | "film" => {
            normalized_kind == "feature"
                || normalized_kind == "tv movie"
                || normalized_kind == "short"
        }
        _ => true,
    }
}

/// A trailing 4-digit year in the query ("Dune 2021", "Movie (2010)") is
/// treated as a year hint rather than a title token.
fn split_trailing_year(query: &str, explicit: Option<i32>) -> (String, Option<i32>) {
    let trimmed = query.trim();
    if explicit.is_some() {
        return (trimmed.to_string(), explicit);
    }
    let mut parts: Vec<&str> = trimmed.split_whitespace().collect();
    if parts.len() > 1 {
        if let Some(last) = parts.last().copied() {
            let digits = last.trim_matches(|c: char| !c.is_ascii_digit());
            if digits.len() == 4 {
                if let Ok(year) = digits.parse::<i32>() {
                    if (1900..=2099).contains(&year) {
                        parts.pop();
                        return (parts.join(" "), Some(year));
                    }
                }
            }
        }
    }
    (trimmed.to_string(), explicit)
}

/// Score how well a suggestion matches the query. Rejects unrelated titles so a
/// noisy filename suffix cannot silently produce the wrong film's poster, while
/// still tolerating extra release-noise words around an otherwise matching title.
fn candidate_score(query_tokens: &[String], item: &ImdbItem, year: Option<i32>) -> Option<i32> {
    if query_tokens.is_empty() {
        return None;
    }
    let candidate_tokens = title_tokens(&item.l);
    if candidate_tokens.is_empty() {
        return None;
    }

    let query_set: HashSet<&str> = query_tokens.iter().map(String::as_str).collect();
    let matched = candidate_tokens
        .iter()
        .filter(|token| query_set.contains(token.as_str()))
        .count();
    if matched == 0 {
        return None;
    }

    let candidate_coverage = matched as f32 / candidate_tokens.len() as f32;
    let query_coverage = matched as f32 / query_tokens.len() as f32;

    // Extra words in the query are usually release noise ("Kannada Hd",
    // "1080p", "Uncut"). Extra words in the candidate mean it is a different
    // title (a sequel, a longer variant), so reject those.
    if candidate_coverage < 0.66 {
        return None;
    }

    let is_exact = matched == query_tokens.len() && candidate_tokens.len() == query_tokens.len();
    let mut score = (candidate_coverage * 70.0 + query_coverage * 60.0) as i32;
    if is_exact {
        score += 40;
    }
    let extra_query_tokens = query_tokens.len().saturating_sub(matched) as i32;
    score -= extra_query_tokens * 3;

    if let (Some(wanted), Some(candidate_year)) = (year, item.y) {
        let diff = (candidate_year - wanted).abs();
        if diff == 0 {
            score += 30;
        } else if diff <= 1 {
            score += 10;
        } else {
            // Filenames occasionally carry an off-by-several-scale year; keep
            // the candidate but prefer one whose year matches.
            score -= 25;
        }
    }
    Some(score)
}

fn pick_best_candidate(
    items: Vec<ImdbItem>,
    query: &str,
    year: Option<i32>,
    kind_hint: Option<&str>,
) -> Option<ImdbItem> {
    let query_tokens = title_tokens(query);
    let mut best: Option<(i32, ImdbItem)> = None;
    for item in items
        .into_iter()
        .filter(|item| item.id.starts_with("tt") && kind_matches_hint(item.q.as_deref(), kind_hint))
    {
        let Some(score) = candidate_score(&query_tokens, &item, year) else {
            continue;
        };
        // Keep the first candidate on ties so the suggestion endpoint's
        // relevance ordering is preserved (important for generic one-word titles).
        if best.as_ref().is_none_or(|(best_score, _)| score > *best_score) {
            best = Some((score, item));
        }
    }
    best.map(|(_, item)| item)
}

pub async fn get_movie_poster(
    query: &str,
    year: Option<i32>,
    kind_hint: Option<&str>,
) -> Result<Option<MovieDetails>, reqwest::Error> {
    let (query, year) = split_trailing_year(query, year);

    // The IMDb suggestion endpoint is prefix-based: release noise left after
    // the title ("Her 2013 Bluray 720p", "Ramayana Kannada Hd") stops it
    // returning the film at all. Conversely, generic one-word titles ("Charlie")
    // often only surface when the year is appended to the query. Try the full
    // query plus a year-suffixed variant, then drop trailing words.
    let tokens: Vec<&str> = query.split_whitespace().collect();
    let mut bases: Vec<String> = vec![query.clone()];
    if tokens.len() > 1 {
        for trim in 1..=4.min(tokens.len() - 1) {
            bases.push(tokens[..tokens.len() - trim].join(" "));
        }
    }
    let year_suffix = year.map(|y| y.to_string());
    let mut attempts: Vec<String> = Vec::new();
    for base in bases {
        let has_year = year_suffix
            .as_deref()
            .map(|y| base.split_whitespace().any(|t| t == y))
            .unwrap_or(false);
        if let Some(y) = year_suffix.as_deref().filter(|_| !has_year) {
            attempts.push(format!("{} {}", base, y));
        }
        attempts.push(base);
    }

    for attempt in attempts {
        if let Some(details) = lookup_movie_details(&attempt, year, kind_hint).await? {
            return Ok(Some(details));
        }
    }
    Ok(None)
}

async fn lookup_movie_details(
    query: &str,
    year: Option<i32>,
    kind_hint: Option<&str>,
) -> Result<Option<MovieDetails>, reqwest::Error> {
    let mut url = reqwest::Url::parse("https://v3.sg.media-imdb.com/suggestion/x/")
        .expect("IMDb suggestion base URL should be valid");
    let path_segment = format!("{}.json", query.trim());
    url.path_segments_mut()
        .expect("IMDb suggestion base URL should support path segments")
        .push(&path_segment);

    let response = imdb_client().get(url).send().await?;
    if !response.status().is_success() {
        return Ok(None);
    }
    let imdb_data: ImdbResponse = response.json().await?;

    let Some(m) = pick_best_candidate(imdb_data.d, query, year, kind_hint) else {
        return Ok(None);
    };

    let mut details = MovieDetails {
        title: m.l,
        imdb_id: m.id.clone(),
        poster_url: m.i.map(|img| img.image_url),
        banner_url: None,
        trailer_streams: Vec::new(),
        plot: None,
        rating: None,
        genres: Vec::new(),
        directors: Vec::new(),
        full_cast: Vec::new(),
        cast: m.s.unwrap_or_default(),
        year: m.y.unwrap_or_default(),
    };

    // The suggestion endpoint only carries title/year/poster. Everything else
    // (plot, rating, genres, cast, backdrop) comes from Cinemeta.
    //
    // This used to scrape the JSON-LD block out of the IMDb title page, but
    // imdb.com now sits behind AWS WAF: every request returns a 202 bot
    // challenge with no payload, so plot/rating/genres/cast were permanently
    // null and the UI showed a title and nothing else. Cinemeta serves the same
    // IMDb-derived metadata as JSON with no key and no challenge.
    let kind = cinemeta_kind(m.q.as_deref());
    if let Ok(Some(meta)) = fetch_cinemeta(&m.id, kind).await {
        apply_cinemeta(&mut details, meta);
    }

    Ok(Some(details))
}

#[derive(Deserialize)]
struct CinemetaMeta {
    description: Option<String>,
    #[serde(rename = "imdbRating")]
    imdb_rating: Option<String>,
    genre: Option<Vec<String>>,
    genres: Option<Vec<String>>,
    director: Option<Vec<String>>,
    cast: Option<Vec<String>>,
    poster: Option<String>,
    background: Option<String>,
}

#[derive(Deserialize)]
struct CinemetaResponse {
    meta: Option<CinemetaMeta>,
}

async fn fetch_cinemeta(imdb_id: &str, kind: &str) -> Result<Option<CinemetaMeta>, reqwest::Error> {
    let url = format!("https://v3-cinemeta.strem.io/meta/{}/{}.json", kind, imdb_id);
    let response = imdb_client().get(url).send().await?.error_for_status()?;
    // An unknown id returns a bare `{}`, so `meta` is absent rather than empty.
    Ok(response.json::<CinemetaResponse>().await?.meta)
}

fn apply_cinemeta(details: &mut MovieDetails, meta: CinemetaMeta) {
    if let Some(description) = meta.description.filter(|d| !d.trim().is_empty()) {
        details.plot = Some(description);
    }

    if details.rating.is_none() {
        details.rating = meta
            .imdb_rating
            .as_deref()
            .and_then(|value| value.trim().parse::<f64>().ok());
    }

    let genres = meta.genres.or(meta.genre).unwrap_or_default();
    if details.genres.is_empty() {
        details.genres = genres;
    }
    if details.directors.is_empty() {
        details.directors = meta.director.unwrap_or_default();
    }
    if details.full_cast.is_empty() {
        details.full_cast = meta
            .cast
            .unwrap_or_default()
            .into_iter()
            .map(|name| CastMember {
                name,
                role: "Actor".to_string(),
                headshot_url: None,
            })
            .collect();
    }
    if details.cast.is_empty() {
        details.cast = details
            .full_cast
            .iter()
            .map(|member| member.name.as_str())
            .collect::<Vec<_>>()
            .join(", ");
    }

    // Cinemeta's `background` is a wide backdrop, which suits the hero banner
    // far better than the portrait poster.
    if let Some(background) = meta.background.filter(|url| !url.is_empty()) {
        details.banner_url = Some(background);
    }

    // The suggestion endpoint only ever offers one 700px still. Cinemeta serves
    // the same artwork through a resizing proxy, so prefer it and keep the
    // suggestion image as the fallback for titles Cinemeta has no art for.
    if let Some(poster) = meta.poster.filter(|url| !url.is_empty()) {
        details.poster_url = upgrade_cinemeta_image(&poster, "poster");
    }
}

/// Cinemeta points every poster at its 300x450 rendition, which is visibly soft
/// in the grid and on the detail modal. The proxy serves larger renditions
/// under a different path segment, so swap it in place of a size we don't want.
fn upgrade_cinemeta_image(url: &str, kind: &str) -> Option<String> {
    let smallest = format!("/{}/small/", kind);
    if url.contains(&smallest) {
        Some(url.replace(&smallest, &format!("/{}/large/", kind)))
    } else {
        Some(url.to_string())
    }
}

fn imdb_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();

    CLIENT.get_or_init(|| {
        let mut headers = reqwest::header::HeaderMap::new();
        headers.insert(
            reqwest::header::ACCEPT_LANGUAGE,
            reqwest::header::HeaderValue::from_static("en-US,en;q=0.9"),
        );
        headers.insert(
            reqwest::header::REFERER,
            reqwest::header::HeaderValue::from_static("https://www.imdb.com/"),
        );

        reqwest::Client::builder()
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36")
        .default_headers(headers)
        .timeout(Duration::from_secs(10))
        .build()
        .expect("IMDb reqwest client should build")
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn blank_details() -> MovieDetails {
        MovieDetails {
            title: "Inception".to_string(),
            imdb_id: "tt1375666".to_string(),
            poster_url: None,
            banner_url: None,
            trailer_streams: Vec::new(),
            plot: None,
            rating: None,
            genres: Vec::new(),
            directors: Vec::new(),
            full_cast: Vec::new(),
            cast: String::new(),
            year: 2010,
        }
    }

    const PAYLOAD: &str = r#"{"meta":{
      "name":"Inception",
      "description":"A thief who steals corporate secrets.",
      "imdbRating":"8.8",
      "genre":["Adventure","Sci-Fi"],
      "genres":["Adventure","Sci-Fi"],
      "director":["Christopher Nolan"],
      "cast":["Leonardo DiCaprio","Elliot Page"],
      "poster":"https://images.metahub.space/poster/small/tt1375666/img",
      "background":"https://images.metahub.space/background/medium/tt1375666/img"
    }}"#;

    fn cinemeta() -> CinemetaMeta {
        let parsed: CinemetaResponse = serde_json::from_str(PAYLOAD).expect("fixture should parse");
        parsed.meta.expect("fixture should carry meta")
    }

    #[test]
    fn cinemeta_fills_the_fields_the_suggestion_endpoint_omits() {
        let mut details = blank_details();
        apply_cinemeta(&mut details, cinemeta());

        assert_eq!(details.rating, Some(8.8));
        assert_eq!(details.plot.as_deref(), Some("A thief who steals corporate secrets."));
        assert_eq!(details.genres, vec!["Adventure", "Sci-Fi"]);
        assert_eq!(details.directors, vec!["Christopher Nolan"]);
        assert_eq!(details.full_cast.len(), 2);
        assert_eq!(details.cast, "Leonardo DiCaprio, Elliot Page");
    }

    #[test]
    fn the_type_filter_accepts_the_strings_imdb_actually_returns() {
        // "TV series" is what the API emits. Matching on "tvSeries" rejected
        // every show and sent the lookup off to an unrelated film.
        assert!(is_wanted_kind(Some("TV series")));
        assert!(is_wanted_kind(Some("feature")));
        assert!(is_wanted_kind(Some("TV mini-series")));
        assert!(is_wanted_kind(Some("TV movie")));
        assert!(is_wanted_kind(None));
        assert!(is_wanted_kind(Some("short")));
        assert!(!is_wanted_kind(Some("video game")));
        assert!(!is_wanted_kind(Some("music video")));
    }

    #[test]
    fn cinemeta_uses_the_series_path_for_shows() {
        assert_eq!(cinemeta_kind(Some("TV series")), "series");
        assert_eq!(cinemeta_kind(Some("TV mini-series")), "series");
        assert_eq!(cinemeta_kind(Some("feature")), "movie");
        assert_eq!(cinemeta_kind(None), "movie");
    }

    #[test]
    fn an_unknown_id_yields_no_meta() {
        let parsed: CinemetaResponse = serde_json::from_str("{}").unwrap();
        assert!(parsed.meta.is_none());
    }

    #[test]
    fn cinemeta_artwork_is_preferred_over_the_suggestion_still() {
        let mut details = blank_details();
        details.poster_url = Some("https://suggestion/700px.jpg".to_string());
        apply_cinemeta(&mut details, cinemeta());

        // Cinemeta wins, but not at its default 300x450 rendition.
        assert_eq!(
            details.poster_url.as_deref(),
            Some("https://images.metahub.space/poster/large/tt1375666/img")
        );
        assert_eq!(
            details.banner_url.as_deref(),
            Some("https://images.metahub.space/background/medium/tt1375666/img")
        );
    }

    #[test]
    fn the_suggestion_poster_survives_when_cinemeta_has_no_art() {
        let mut details = blank_details();
        details.poster_url = Some("https://suggestion/700px.jpg".to_string());
        let mut meta = cinemeta();
        meta.poster = None;
        meta.background = None;
        apply_cinemeta(&mut details, meta);

        assert_eq!(
            details.poster_url.as_deref(),
            Some("https://suggestion/700px.jpg")
        );
    }

    #[test]
    fn poster_upgrade_only_rewrites_the_small_rendition() {
        assert_eq!(
            upgrade_cinemeta_image(
                "https://images.metahub.space/poster/small/tt1/img",
                "poster"
            )
            .as_deref(),
            Some("https://images.metahub.space/poster/large/tt1/img")
        );
        // Anything already pointing elsewhere is left exactly as it is.
        assert_eq!(
            upgrade_cinemeta_image("https://images.metahub.space/poster/large/tt1/img", "poster")
                .as_deref(),
            Some("https://images.metahub.space/poster/large/tt1/img")
        );
        assert_eq!(
            upgrade_cinemeta_image("https://m.media-amazon.com/x.jpg", "poster").as_deref(),
            Some("https://m.media-amazon.com/x.jpg")
        );
    }

    #[test]
    fn a_blank_description_is_not_stored_as_a_plot() {
        let mut details = blank_details();
        let mut meta = cinemeta();
        meta.description = Some("   ".to_string());
        apply_cinemeta(&mut details, meta);

        assert_eq!(details.plot, None);
    }

    fn suggestion(id: &str, title: &str, year: Option<i32>, kind: Option<&str>) -> ImdbItem {
        ImdbItem {
            id: id.to_string(),
            l: title.to_string(),
            s: None,
            y: year,
            i: None,
            q: kind.map(str::to_string),
        }
    }

    #[test]
    fn noisy_query_suffix_does_not_win_over_the_real_title() {
        let items = vec![
            suggestion("tt0133093", "The Matrix", Some(1999), Some("feature")),
            suggestion("tt9999999", "The Matrix Reloaded", Some(2003), Some("feature")),
        ];
        let picked = pick_best_candidate(items, "The Matrix", None, None).unwrap();
        assert_eq!(picked.id, "tt0133093");
    }

    #[test]
    fn unrelated_results_are_rejected() {
        let items = vec![
            suggestion("tt1111111", "Interception", None, Some("feature")),
            suggestion("tt2222222", "Something Else Entirely", Some(2020), Some("feature")),
        ];
        assert!(pick_best_candidate(items, "Inception", None, None).is_none());
    }

    #[test]
    fn year_hint_selects_between_remakes() {
        let items = vec![
            suggestion("tt0087182", "Dune", Some(1984), Some("feature")),
            suggestion("tt1160419", "Dune", Some(2021), Some("feature")),
        ];
        let (query, year) = split_trailing_year("Dune 2021", None);
        assert_eq!(year, Some(2021));
        let picked = pick_best_candidate(items, &query, year, None).unwrap();
        assert_eq!(picked.id, "tt1160419");

        let items = vec![
            suggestion("tt0087182", "Dune", Some(1984), Some("feature")),
            suggestion("tt1160419", "Dune", Some(2021), Some("feature")),
        ];
        let picked = pick_best_candidate(items, "Dune", Some(1984), None).unwrap();
        assert_eq!(picked.id, "tt0087182");
    }

    #[test]
    fn kind_hint_filters_shows_from_films() {
        let items = vec![
            suggestion("tt0000001", "Dark", Some(2017), Some("TV series")),
            suggestion("tt0000002", "The Dark Knight", Some(2008), Some("feature")),
        ];
        let picked = pick_best_candidate(items, "Dark", None, Some("tv")).unwrap();
        assert_eq!(picked.id, "tt0000001");
    }

    #[test]
    fn release_noise_around_the_title_is_tolerated() {
        let items = vec![suggestion(
            "tt37535100",
            "Bethlehem Kudumba Unit",
            Some(2026),
            Some("feature"),
        )];
        // Filenames may leave language/quality words in the query.
        let picked = pick_best_candidate(
            items,
            "Bethlehem Kudumba Unit Kannada Hq Hdrip",
            Some(2026),
            None,
        )
        .unwrap();
        assert_eq!(picked.id, "tt37535100");

        let items = vec![suggestion("tt3000001", "Ramayana", Some(2026), Some("feature"))];
        let picked = pick_best_candidate(items, "Ramayana Kannada Hd", None, None).unwrap();
        assert_eq!(picked.id, "tt3000001");
    }

    #[test]
    fn a_single_candidate_survives_a_year_mismatch() {
        let items = vec![suggestion(
            "tt1848926",
            "Hello Ghost",
            Some(2010),
            Some("feature"),
        )];
        let picked = pick_best_candidate(items, "Hello Ghost", Some(2024), None).unwrap();
        assert_eq!(picked.id, "tt1848926");
    }

    #[test]
    fn apostrophes_do_not_split_title_tokens() {
        let items = vec![suggestion(
            "tt27950365",
            "Nagendran's Honeymoons",
            Some(2024),
            Some("TV series"),
        )];
        let picked = pick_best_candidate(items, "Nagendrans Honeymoons", Some(2024), None).unwrap();
        assert_eq!(picked.id, "tt27950365");
    }

    #[test]
    fn first_candidate_wins_ties() {
        let items = vec![
            suggestion("tt38235589", "Kurukshetra", Some(2025), Some("TV series")),
            suggestion("tt7968456", "Kurukshetra", Some(2019), Some("feature")),
        ];
        let picked = pick_best_candidate(items, "Kurukshetra", None, None).unwrap();
        assert_eq!(picked.id, "tt38235589");
    }
}
