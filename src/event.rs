use std::borrow::Cow;

use http::StatusCode;
use serde::{Deserialize, Serialize};

use crate::Exposed;

/// An event that can be sent from the client, usually derived via `#[derive(Event)]`.
///
/// Since the client controls the payload, events must implement [`Exposed`]. Its `validate` runs
/// before the event is handled. This only works for derived events: payloads of events that
/// implement `Event` manually are not validated.
///
/// `#[derive(Event)]` also derives `Exposed` (and accepts its `#[exposed(..)]` attributes). To
/// implement `Exposed` manually instead, add `#[event(manual_exposed)]`.
pub trait Event: Exposed {
    // TODO: enforce restrictions on compile time?
    /// Must not contain a comma (',').
    const ID: &'static str;
}

pub const fn event_id<T: Event>() -> &'static str {
    T::ID
}

impl Event for () {
    const ID: &'static str = "()";
}

impl Event for usize {
    const ID: &'static str = "usize";
}

impl Event for String {
    const ID: &'static str = "str";
}

impl Event for &'static str {
    const ID: &'static str = "str";
}

impl Event for bool {
    const ID: &'static str = "bool";
}

/// An event with its type erased: the [`Event::ID`] of its type and its serialized payload, which
/// is all that ends up in an event attribute (e.g. `cabin-click`). It allows to pass an event
/// around as data, e.g. as a boundary argument, which can't be generic over the event. A
/// boundary that receives it handles it as its original type (and validates it as such).
///
/// The `on_*` methods (e.g. `on_click`) accept it as well as any event ([`IntoEvent`]).
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct AnyEvent {
    id: Cow<'static, str>,
    /// JSON
    payload: String,
}

impl AnyEvent {
    pub fn new<E: Event + Serialize>(event: &E) -> Result<Self, serde_json::Error> {
        Ok(Self {
            id: Cow::Borrowed(E::ID),
            payload: serde_json::to_string(event)?,
        })
    }

    pub fn id(&self) -> &str {
        &self.id
    }

    /// The serialized payload (JSON).
    pub fn payload(&self) -> &str {
        &self.payload
    }
}

/// As a boundary argument, an `AnyEvent` is client-supplied, so it could name any event. That
/// doesn't open anything up, as a client can send any event to a boundary anyway. Only its form is
/// checked here, its payload is validated by the boundary that handles it.
impl Exposed for AnyEvent {
    async fn validate(&self) -> Result<(), crate::Error> {
        // Event ids must not contain a comma (see [`Event::ID`])
        if self.id.is_empty() || self.id.contains(',') {
            return Err(crate::Error::from_status_code_and_reason(
                StatusCode::BAD_REQUEST,
                "invalid event id",
            ));
        }
        if serde_json::from_str::<serde::de::IgnoredAny>(&self.payload).is_err() {
            return Err(crate::Error::from_status_code_and_reason(
                StatusCode::BAD_REQUEST,
                "invalid event payload",
            ));
        }
        Ok(())
    }
}

/// Anything the `on_*` methods (e.g. `on_click`) accept: any event, or an already erased
/// [`AnyEvent`]. They erase the event right away.
pub trait IntoEvent {
    fn into_any_event(self) -> Result<AnyEvent, serde_json::Error>;
}

impl<E: Event + Serialize> IntoEvent for E {
    fn into_any_event(self) -> Result<AnyEvent, serde_json::Error> {
        AnyEvent::new(&self)
    }
}

impl IntoEvent for AnyEvent {
    fn into_any_event(self) -> Result<AnyEvent, serde_json::Error> {
        Ok(self)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::html::elements::common::Common as _;
    use crate::render::Renderer;
    use crate::{View, html};

    #[derive(Serialize, Deserialize)]
    struct Delete {
        id: i64,
        note: String,
    }

    impl Exposed for Delete {}

    impl Event for Delete {
        const ID: &'static str = "Delete";
    }

    async fn render(view: impl View) -> String {
        view.render(Renderer::new(false, true))
            .await
            .unwrap()
            .end()
            .html
    }

    /// An erased event renders the same attributes as the event itself.
    #[tokio::test]
    async fn test_erased_event_renders_the_same() {
        let event = || Delete {
            id: 42,
            note: r#"a "quoted" <note>"#.to_string(),
        };
        let typed = render(html::button(()).on_click(event())).await;
        let erased = render(html::button(()).on_click(AnyEvent::new(&event()).unwrap())).await;
        assert_eq!(typed, erased);
        assert!(typed.contains(r#"cabin-click="Delete""#), "{typed}");
    }

    /// As a boundary argument, an erased event goes to the client and back.
    #[tokio::test]
    async fn test_erased_event_round_trip() {
        let event = AnyEvent::new(&Delete {
            id: 1,
            note: String::new(),
        })
        .unwrap();
        let json = serde_json::to_string(&event).unwrap();
        let event2: AnyEvent = serde_json::from_str(&json).unwrap();
        assert_eq!(event, event2);
        assert!(event2.validate().await.is_ok());
    }

    #[tokio::test]
    async fn test_erased_event_validation() {
        let event = |id: &str, payload: &str| AnyEvent {
            id: Cow::Owned(id.to_string()),
            payload: payload.to_string(),
        };
        assert!(event("Delete", "{}").validate().await.is_ok());
        assert!(event("", "{}").validate().await.is_err());
        assert!(event("A,B", "{}").validate().await.is_err());
        assert!(event("Delete", "{").validate().await.is_err());
    }
}
