use serde::{Deserialize, Serialize};
use std::{sync::OnceLock, time::Duration};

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

pub async fn get_movie_poster(query: &str) -> Result<Option<MovieDetails>, reqwest::Error> {
    let mut url = reqwest::Url::parse("https://v3.sg.media-imdb.com/suggestion/x/")
        .expect("IMDb suggestion base URL should be valid");
    let path_segment = format!("{}.json", query.trim());
    url.path_segments_mut()
        .expect("IMDb suggestion base URL should support path segments")
        .push(&path_segment);

    let response = imdb_client().get(url).send().await?.error_for_status()?;
    let imdb_data: ImdbResponse = response.json().await?;

    let best_match = imdb_data.d.into_iter().find(|item| {
        item.id.starts_with("tt") && is_wanted_kind(item.q.as_deref())
    });

    let Some(m) = best_match else {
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
}
