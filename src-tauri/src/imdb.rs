use reqwest;
use serde::{Deserialize, Serialize};
use serde_json::Value;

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
    let query_formatted = query.trim().replace(' ', "%20");

    let url = format!(
        "https://v3.sg.media-imdb.com/suggestion/x/{}.json",
        query_formatted
    );

    let mut headers = reqwest::header::HeaderMap::new();
    headers.insert(reqwest::header::ACCEPT, "application/json".parse().unwrap());
    headers.insert(reqwest::header::ACCEPT_LANGUAGE, "en-US,en;q=0.9".parse().unwrap());
    headers.insert(reqwest::header::ORIGIN, "https://www.imdb.com".parse().unwrap());
    headers.insert(reqwest::header::REFERER, "https://www.imdb.com/".parse().unwrap());

    let client = reqwest::Client::builder()
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36")
        .default_headers(headers)
        .build()?;

    let response = client.get(&url).send().await?;
    let imdb_data: ImdbResponse = response.json().await?;

    let best_match = imdb_data.d.into_iter().find(|item| {
        let is_valid_type = item.q.as_deref().map_or(true, |q| {
            q == "feature" || q == "tvSeries" || q == "TV mini-series" || q == "TV movie"
        });
        item.id.starts_with("tt") && is_valid_type
    });

    if let Some(m) = best_match {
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

        Ok(Some(details))
    } else {
        Ok(None)
    }
}
