//! `Cow<'static, str>` and `&'static str` (implemented for any lifetime) can be nested in other
//! types that implement `Exposed` (e.g. `Option`), which requires an impl for any lifetime.

use std::borrow::Cow;

#[derive(cabin::Exposed)]
pub struct Labels {
    pub text: Cow<'static, str>,
    pub optional: Option<Cow<'static, str>>,
    pub list: Vec<Cow<'static, str>>,
    pub str: Option<&'static str>,
}

#[tokio::test]
async fn test_nested_cow() {
    use cabin::Exposed as _;
    let labels = Labels {
        text: "a".into(),
        optional: Some("b".into()),
        list: vec!["c".into()],
        str: Some("d"),
    };
    assert!(labels.validate().await.is_ok());
}
