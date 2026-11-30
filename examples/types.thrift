namespace go example.types

enum Status {
  UNKNOWN = 0,
  ACTIVE = 1,
}

/**
 * A user record returned by the service.
 */
struct User {
  // Stable user identifier.
  1: required i64 id,
  // Display name.
  2: optional string name,
  3: optional map<string, list<string>> labels,
  4: optional Status status = Status.UNKNOWN,
} (description = "User 😀")

exception NotFound {
  1: string message,
}

/** Parameters for looking up a user. */
struct GetUserRequest {
  1: required i64 id,
}

/** The result of a user lookup. */
struct GetUserResponse {
  1: optional User user,
}
