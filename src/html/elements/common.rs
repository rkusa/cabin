use std::borrow::Cow;
use std::fmt;

use cabin_macros::Attribute;

use crate::event::IntoEvent;
use crate::html::attributes::{Attributes, WithAttribute};
use crate::html::events::CustomEvent;

pub trait Common: WithAttribute {
    /// Unique identifier across the document.
    fn id(self, id: impl Into<Cow<'static, str>>) -> Self::Output<Id> {
        self.with_attribute(Id(id.into()))
    }

    /// The various classes that the element belongs to.
    fn class(mut self, class: impl Into<Cow<'static, str>>) -> Self::Output<Class> {
        let class = if let Some(existing) = self.get_attribute_mut::<Class>() {
            let existing = std::mem::take(existing);
            existing.append(Class(class.into()))
        } else {
            Class(class.into())
        };
        self.with_attribute(class)
    }

    /// Add the `group` class that can be used in combination with
    /// [crate::style::SubStyle::when_group_hover()].
    fn group(mut self) -> Self::Output<Class> {
        let class = if let Some(existing) = self.get_attribute_mut::<Class>() {
            let existing = std::mem::take(existing);
            existing.append(Class("group".into()))
        } else {
            Class("group".into())
        };
        self.with_attribute(class)
    }

    fn on_click(self, event: impl IntoEvent) -> Self::Output<OnClick> {
        self.with_attribute(OnClick(CustomEvent::new("click", event)))
    }

    fn on_mouse_up(self, event: impl IntoEvent) -> Self::Output<OnMouseUp> {
        self.with_attribute(OnMouseUp(CustomEvent::new("mouseup", event)))
    }

    fn on_transition_end(self, event: impl IntoEvent) -> Self::Output<OnTransitionEnd> {
        self.with_attribute(OnTransitionEnd(CustomEvent::new("transitionend", event)))
    }

    fn on_animation_end(self, event: impl IntoEvent) -> Self::Output<OnAnimationEnd> {
        self.with_attribute(OnAnimationEnd(CustomEvent::new("animationend", event)))
    }
}

/// Unique identifier across the document.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Attribute)]
pub struct Id(pub Cow<'static, str>);

/// The various classes that the element belongs to.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Class(pub Cow<'static, str>);

impl Attributes for Class {
    fn render(self, r: &mut crate::render::ElementRenderer) -> Result<(), crate::Error> {
        if !self.0.is_empty() {
            r.attribute("class", self.0);
        }
        Ok(())
    }
}

pub struct OnClick(CustomEvent);

impl Attributes for OnClick {
    fn render(self, r: &mut crate::render::ElementRenderer) -> Result<(), crate::Error> {
        self.0.render(r)
    }
}

pub struct OnMouseUp(CustomEvent);

impl Attributes for OnMouseUp {
    fn render(self, r: &mut crate::render::ElementRenderer) -> Result<(), crate::Error> {
        self.0.render(r)
    }
}

pub struct OnTransitionEnd(CustomEvent);

impl Attributes for OnTransitionEnd {
    fn render(self, r: &mut crate::render::ElementRenderer) -> Result<(), crate::Error> {
        self.0.render(r)
    }
}

pub struct OnAnimationEnd(CustomEvent);

impl Attributes for OnAnimationEnd {
    fn render(self, r: &mut crate::render::ElementRenderer) -> Result<(), crate::Error> {
        self.0.render(r)
    }
}

impl Class {
    pub fn append(self, other: Class) -> Class {
        if self.0.is_empty() {
            return other;
        } else if other.0.is_empty() {
            return self;
        }
        match self.0 {
            Cow::Borrowed(s) => Class(Cow::Owned(format!("{s} {other}"))),
            Cow::Owned(mut s) => {
                if !s.is_empty() {
                    s += " ";
                }
                s += &other.0;
                Class(Cow::Owned(s))
            }
        }
    }

    pub fn append_when(self, condition: bool, other: Class) -> Class {
        if !condition { self } else { self.append(other) }
    }
}

impl Default for Class {
    fn default() -> Self {
        Class(Cow::Borrowed(""))
    }
}

impl From<Class> for Cow<'static, str> {
    fn from(value: Class) -> Self {
        value.0
    }
}

impl From<Option<&'static str>> for Class {
    fn from(value: Option<&'static str>) -> Self {
        Class(value.map(Cow::Borrowed).unwrap_or(Cow::Borrowed("")))
    }
}

impl fmt::Display for Class {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(f)
    }
}
