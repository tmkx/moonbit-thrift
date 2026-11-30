include "types.thrift"
namespace go example.service

typedef i64 UserId
const map<string, string> DEFAULT_LABELS = {"environment": "development"}

service UserService {
  types.GetUserResponse getUser(1: types.GetUserRequest req) throws (1: types.NotFound missing) (api.get = "/v1/users", api.handler_path = "v1/user", api.category = "User"),
  oneway void ping(),
}
