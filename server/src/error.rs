use std::fmt;

/// What went wrong, and what a caller may be told about it.
#[derive(Debug, Clone)]
pub struct Error {
    pub message: String,
    /// The status the request is answered with.
    pub status: u16,
    /// Whether the message describes the request rather than the server, and so may be sent back.
    pub exposed: bool,
}

pub type Result<T> = std::result::Result<T, Error>;

impl Error {
    pub fn new(message: impl Into<String>) -> Self {
        Self { message: message.into(), status: 500, exposed: false }
    }

    /// A request that cannot be read or acted on, answered with the reason.
    pub fn refused(status: u16, message: impl Into<String>) -> Self {
        Self { message: message.into(), status, exposed: true }
    }

    /// A handler that needs a field the request did not send.
    pub fn missing(what: &str) -> Self {
        Self::new(format!("The request has no {what}"))
    }

    pub fn context(mut self, what: impl fmt::Display) -> Self {
        self.message = format!("{what}: {}", self.message);
        self
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for Error {}

macro_rules! from_errors {
    ($($type:ty),+ $(,)?) => {
        $(impl From<$type> for Error {
            fn from(error: $type) -> Self {
                Self::new(error.to_string())
            }
        })+
    };
}

from_errors!(
    std::io::Error,
    serde_json::Error,
    regex::Error,
    url::ParseError,
    bcrypt::BcryptError,
    tokio::task::JoinError,
    deadpool_postgres::PoolError,
    deadpool_postgres::BuildError,
    rustls::Error,
    rustls::client::VerifierBuilderError,
);

impl From<mongodb::error::Error> for Error {
    fn from(error: mongodb::error::Error) -> Self {
        // What the server said, without the details of what was asked.
        use mongodb::error::{ErrorKind, WriteFailure};
        Self::new(match &*error.kind {
            ErrorKind::Command(error) => error.message.clone(),
            ErrorKind::Write(WriteFailure::WriteError(error)) => error.message.clone(),
            ErrorKind::InsertMany(errors) => {
                let first = errors.write_errors.iter().flatten().next();
                first.map_or("Records could not be added".into(), |error| error.message.clone())
            }
            kind => kind.to_string(),
        })
    }
}

impl From<redis::RedisError> for Error {
    fn from(error: redis::RedisError) -> Self {
        // What Redis said, without what its crate makes of it.
        match (error.code(), error.detail()) {
            (Some(code), Some(detail)) => Self::new(format!("{code} {detail}")),
            _ => Self::new(error.to_string()),
        }
    }
}

impl From<String> for Error {
    fn from(message: String) -> Self {
        Self::new(message)
    }
}

impl From<reqwest::Error> for Error {
    fn from(error: reqwest::Error) -> Self {
        // Its own text only says that a request failed. Why is underneath. The address is left
        // out, as it can hold a key.
        let error = error.without_url();
        let causes = std::iter::successors(std::error::Error::source(&error), |cause| cause.source());
        Self::new(causes.fold(error.to_string(), |text, cause| format!("{text}: {cause}")))
    }
}

impl From<tokio_postgres::Error> for Error {
    fn from(error: tokio_postgres::Error) -> Self {
        // Its own text is only "db error". What the database said is underneath.
        match error.as_db_error() {
            Some(db) => Self::new(format!("PostgreSQL: {} ({})", db.message(), db.code().code())),
            None => {
                let causes = std::iter::successors(std::error::Error::source(&error), |cause| cause.source());
                Self::new(causes.fold(format!("PostgreSQL: {error}"), |text, cause| format!("{text}: {cause}")))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redis_is_quoted_without_what_its_crate_makes_of_it() {
        let said = redis::parse_redis_value(b"-NOAUTH Authentication required.\r\n").unwrap();
        assert_eq!(Error::from(said.extract_error().unwrap_err()).message, "NOAUTH Authentication required.");
        let error = redis::RedisError::from(std::io::Error::other("it is gone"));
        assert_eq!(Error::from(error).message, "it is gone");
    }
}
