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

    let client = reqwest::Client::builder()
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36")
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

        let page_url = format!("https://www.imdb.com/title/{}/", details.imdb_id);
        if let Ok(res) = client.get(&page_url).send().await {
            if let Ok(html) = res.text().await {
                let script_start = r#"<script id="__NEXT_DATA__" type="application/json">"#;
                if let Some(start_idx) = html.find(script_start) {
                    let json_start = start_idx + script_start.len();
                    if let Some(end_offset) = html[json_start..].find("</script>") {
                        let json_str = &html[json_start..json_start + end_offset];

                        if let Ok(v) = serde_json::from_str::<Value>(json_str) {
                            let above_the_fold = &v["props"]["pageProps"]["aboveTheFoldData"];
                            let main_column = &v["props"]["pageProps"]["mainColumnData"];

                            if above_the_fold.is_object() {
                                // Banner + trailer streams
                                if let Some(edges) =
                                    above_the_fold["primaryVideos"]["edges"].as_array()
                                {
                                    if !edges.is_empty() {
                                        let first_node = &edges[0]["node"];
                                        if let Some(url) =
                                            first_node["thumbnail"]["url"].as_str()
                                        {
                                            details.banner_url = Some(url.to_string());
                                        }

                                        if let Some(playback_urls) =
                                            first_node["playbackURLs"].as_array()
                                        {
                                            for p in playback_urls {
                                                if let (Some(url), Some(mime), Some(def)) = (
                                                    p["url"].as_str(),
                                                    p["videoMimeType"].as_str(),
                                                    p["videoDefinition"].as_str(),
                                                ) {
                                                    details.trailer_streams.push(TrailerStream {
                                                        url: url.to_string(),
                                                        mime_type: mime.to_string(),
                                                        definition: def.to_string(),
                                                    });
                                                }
                                            }
                                        }
                                    }
                                }

                                // Plot
                                if let Some(plot) =
                                    above_the_fold["plot"]["plotText"]["plainText"].as_str()
                                {
                                    details.plot = Some(plot.to_string());
                                }

                                // Rating
                                if let Some(rating) =
                                    above_the_fold["ratingsSummary"]["aggregateRating"].as_f64()
                                {
                                    details.rating = Some(rating);
                                }

                                // Genres
                                if let Some(genres_array) =
                                    above_the_fold["genres"]["genres"].as_array()
                                {
                                    for g in genres_array {
                                        if let Some(text) = g["text"].as_str() {
                                            details.genres.push(text.to_string());
                                        }
                                    }
                                }

                                // Directors / Creators
                                let principal_credits = above_the_fold["principalCredits"]
                                    .as_array()
                                    .or_else(|| {
                                        above_the_fold["principalCreditsV2"].as_array()
                                    });

                                if let Some(credits_arr) = principal_credits {
                                    for group in credits_arr {
                                        let cat = group["category"]["text"]
                                            .as_str()
                                            .unwrap_or("");
                                        if cat == "Director"
                                            || cat == "Creator"
                                            || cat == "Directors"
                                        {
                                            if let Some(dirs) = group["credits"].as_array() {
                                                for d in dirs {
                                                    if let Some(name) =
                                                        d["name"]["nameText"]["text"].as_str()
                                                    {
                                                        details.directors.push(name.to_string());
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }

                            if main_column.is_object() {
                                // Full cast
                                let mut cast_source =
                                    main_column["cast"]["edges"].as_array();
                                if cast_source.is_none() {
                                    if let Some(cast_v2) = main_column["castV2"].as_array() {
                                        if !cast_v2.is_empty() {
                                            cast_source =
                                                cast_v2[0]["credits"].as_array();
                                        }
                                    }
                                }

                                if let Some(edges) = cast_source {
                                    for edge in edges {
                                        let node = if edge["node"].is_object() {
                                            &edge["node"]
                                        } else {
                                            edge
                                        };

                                        let name = node["name"]["nameText"]["text"]
                                            .as_str()
                                            .unwrap_or("")
                                            .to_string();
                                        if name.is_empty() {
                                            continue;
                                        }

                                        let headshot_url = node["name"]["primaryImage"]["url"]
                                            .as_str()
                                            .map(|s| s.to_string());

                                        let mut roles = Vec::new();
                                        if let Some(chars) = node["characters"].as_array() {
                                            for c in chars {
                                                if let Some(char_name) = c["name"].as_str() {
                                                    roles.push(char_name.to_string());
                                                }
                                            }
                                        } else if let Some(credited_roles) =
                                            node["creditedRoles"]["edges"].as_array()
                                        {
                                            for cr in credited_roles {
                                                if let Some(chars_edges) =
                                                    cr["node"]["characters"]["edges"].as_array()
                                                {
                                                    for char_node in chars_edges {
                                                        if let Some(char_name) =
                                                            char_node["node"]["name"].as_str()
                                                        {
                                                            roles.push(char_name.to_string());
                                                        }
                                                    }
                                                } else if let Some(chars_flat) =
                                                    cr["node"]["characters"].as_array()
                                                {
                                                    for c in chars_flat {
                                                        if let Some(char_name) =
                                                            c["name"].as_str()
                                                        {
                                                            roles.push(char_name.to_string());
                                                        }
                                                    }
                                                }
                                            }
                                        }

                                        details.full_cast.push(CastMember {
                                            name,
                                            role: roles.join(" / "),
                                            headshot_url,
                                        });
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        Ok(Some(details))
    } else {
        Ok(None)
    }
}
