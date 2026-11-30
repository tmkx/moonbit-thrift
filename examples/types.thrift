namespace go example.types

enum Status {
  UNKNOWN = 0,
  ACTIVE = 1,
}

struct User {
  1: required i64 id,
  2: optional string name,
  3: optional map<string, list<string>> labels,
  4: optional Status status = Status.UNKNOWN,
} (description = "User 😀")

exception NotFound {
  1: string message,
}

struct GetUserRequest {
  1: required i64 id,
}

struct GetUserResponse {
  1: optional User user,
}
