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
        let is_valid_type = item.q.as_deref().map_or(true, |q| {
            q == "feature" || q == "tvSeries" || q == "TV mini-series" || q == "TV movie"
        });
        item.id.starts_with("tt") && is_valid_type
    });

    if let Some(m) = best_match {
        let details = MovieDetails {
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

        Ok(Some(details))
    } else {
        Ok(None)
    }
}

fn imdb_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();

    let mut headers = reqwest::header::HeaderMap::new();
    headers.insert(
        reqwest::header::ACCEPT,
        reqwest::header::HeaderValue::from_static("application/json"),
    );
    headers.insert(
        reqwest::header::ACCEPT_LANGUAGE,
        reqwest::header::HeaderValue::from_static("en-US,en;q=0.9"),
    );
    headers.insert(
        reqwest::header::ORIGIN,
        reqwest::header::HeaderValue::from_static("https://www.imdb.com"),
    );
    headers.insert(
        reqwest::header::REFERER,
        reqwest::header::HeaderValue::from_static("https://www.imdb.com/"),
    );

    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36")
        .default_headers(headers)
        .timeout(Duration::from_secs(10))
        .build()
        .expect("IMDb reqwest client should build")
    })
}
