module Api exposing (Listed, Problem, Record, Session, Sent, call, collection, encode, record, session, shown, typed)

{-| Talking to the server: the JSON API that `openapi.json` describes.
-}

import Dict exposing (Dict)
import Http
import Json.Decode as D
import Json.Encode as E
import Plan exposing (Kind(..))


{-| A record as the server gave it. Which properties it has depends on who is asking.
-}
type alias Record =
    Dict String D.Value


type alias Listed =
    { items : List Record, next : Maybe String, total : Maybe Int }


type alias Session =
    { name : String, roles : List String, permissions : List String, mustChange : Bool }


{-| An RFC 9457 problem document. Status 0 is when no usable answer came.
-}
type alias Problem =
    { status : Int, detail : String, fields : Dict String String }


type alias Sent =
    { method : String, url : String, headers : List ( String, String ), body : Maybe E.Value }


{-| The session is a cookie, which goes along to another origin only when asked for.
-}
call : String -> String -> D.Decoder a -> (Result Problem a -> msg) -> Sent -> Cmd msg
call api failed decoder toMsg { method, url, headers, body } =
    Http.riskyRequest
        { method = method
        , headers = List.map (\( name, value ) -> Http.header name value) headers
        , url = api ++ url
        , body = Maybe.withDefault Http.emptyBody (Maybe.map Http.jsonBody body)
        , expect = Http.expectStringResponse toMsg (read failed decoder)
        , timeout = Just 30000
        , tracker = Nothing
        }


read : String -> D.Decoder a -> Http.Response String -> Result Problem a
read failed decoder response =
    let
        nothing status =
            { status = status, detail = failed, fields = Dict.empty }
    in
    case response of
        Http.GoodStatus_ _ body ->
            -- A 204 has no body, which reads as null.
            D.decodeString decoder
                (if body == "" then
                    "null"

                 else
                    body
                )
                |> Result.mapError (\_ -> nothing 0)

        Http.BadStatus_ { statusCode } body ->
            Err (Result.withDefault (nothing statusCode) (D.decodeString (problem failed statusCode) body))

        _ ->
            Err (nothing 0)


problem : String -> Int -> D.Decoder Problem
problem failed status =
    D.map2 (Problem status)
        (D.oneOf [ D.field "detail" D.string, D.field "title" D.string, D.succeed failed ])
        (D.oneOf
            [ D.field "errors" (D.list (D.map2 Tuple.pair (D.field "field" D.string) (D.field "message" D.string))) |> D.map Dict.fromList
            , D.succeed Dict.empty
            ]
        )


record : D.Decoder Record
record =
    D.dict D.value


collection : D.Decoder Listed
collection =
    D.map3 Listed
        (D.field "items" (D.list record))
        (D.maybe (D.field "nextCursor" D.string))
        (D.maybe (D.field "total" D.int))


session : D.Decoder Session
session =
    D.map4 Session
        (D.at [ "user", "name" ] D.string)
        (D.field "roles" (D.list D.string))
        (D.field "permissions" (D.dict D.value) |> D.map Dict.keys)
        (D.field "mustChangePassword" D.bool)



-- VALUES


{-| A value as it stands in a control. Moments are in UTC, and the label says so.
-}
typed : Kind -> D.Value -> String
typed kind value =
    let
        text =
            Result.withDefault "" (D.decodeValue plain value)
    in
    if kind == DateTime then
        String.left 16 text

    else
        text


plain : D.Decoder String
plain =
    D.oneOf
        [ D.string
        , D.map String.fromInt D.int
        , D.map String.fromFloat D.float
        , D.bool
            |> D.map
                (\yes ->
                    if yes then
                        "true"

                    else
                        "false"
                )
        , D.map2 money (D.field "amountMinor" D.int) (D.field "currency" D.string)
        ]


money : Int -> String -> String
money minor currency =
    let
        decimals =
            if List.member currency [ "CLP", "ISK", "JPY", "KRW", "VND" ] then
                0

            else if List.member currency [ "BHD", "JOD", "KWD", "OMR", "TND" ] then
                3

            else
                2

        sign =
            if minor < 0 then
                "-"

            else
                ""

        digits =
            String.padLeft (decimals + 1) '0' (String.fromInt (abs minor))

        fraction =
            if decimals == 0 then
                ""

            else
                "." ++ String.right decimals digits
    in
    sign ++ String.dropRight decimals digits ++ fraction ++ " " ++ currency


{-| A value as it is read.
-}
shown : Kind -> D.Value -> String
shown kind value =
    let
        text =
            typed kind value
    in
    if kind == DateTime && text /= "" then
        String.replace "T" " " text ++ " UTC"

    else
        text


{-| What was typed, as the API takes it. What makes no sense is sent as it is, and the server says what is wrong.
-}
encode : Kind -> String -> E.Value
encode kind text =
    case kind of
        Bool ->
            E.bool (text == "true")

        Number ->
            case ( String.toInt text, String.toFloat text ) of
                ( Just whole, _ ) ->
                    E.int whole

                ( _, Just number ) ->
                    E.float number

                _ ->
                    E.string text

        DateTime ->
            E.string
                (if String.length text == 16 then
                    text ++ ":00Z"

                 else
                    text
                )

        _ ->
            E.string text
