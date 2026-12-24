module Main exposing (main)

{-| The client: signing in, and the pages of the plan. It decides nothing about
access. What a person may not do is left out where the session says so, and
the server refuses it whatever is shown here.
-}

import Api exposing (Listed, Problem, Record, Session)
import App
import Browser
import Browser.Navigation as Nav
import Dict exposing (Dict)
import Html exposing (..)
import Html.Attributes exposing (..)
import Html.Events exposing (onCheck, onClick, onInput, onSubmit)
import Json.Decode as D
import Json.Encode as E
import Plan exposing (Detail, Field, Form, Input, Kind(..), Link, Listing, Page, Transition, Version(..), View(..))
import Url exposing (Url)
import Url.Builder


main : Program String Model Msg
main =
    Browser.application
        { init = init
        , view = view
        , update = update
        , subscriptions = \_ -> Sub.none
        , onUrlRequest = Followed
        , onUrlChange = Moved
        }



-- MODEL


type alias Model =
    { key : Nav.Key
    , api : String
    , url : Url
    , who : Who
    , screen : Screen

    -- Answers to a page that has been left are thrown away.
    , visit : Int
    , problem : Maybe Problem
    , busy : Bool
    , names : Dict String (List ( String, String ))
    }


type Who
    = Unknown
    | Nobody { email : String, password : String }
    | Somebody Session


type alias Values =
    Dict String String


type Screen
    = Missing
    | Closed
    | Rows Listing { items : List Record, next : Maybe String, page : Int, loaded : Bool, search : String, filters : Values }
    | One Detail String (Maybe Record) (Maybe ( Transition, Values ))
    | Editing Form String (Maybe Record) Values


init : String -> Url -> Nav.Key -> ( Model, Cmd Msg )
init api url key =
    ( { key = key, api = api, url = url, who = Unknown, screen = Missing, visit = 0, problem = Nothing, busy = False, names = Dict.empty }
    , Api.call api words.failed Api.session GotSession (get "/api/session")
    )


words : Plan.Words
words =
    App.plan.words


get : String -> Api.Sent
get url =
    { method = "GET", url = url, headers = [], body = Nothing }



-- UPDATE


type Msg
    = Followed Browser.UrlRequest
    | Moved Url
    | GotSession (Result Problem Session)
    | TypedEmail String
    | TypedPassword String
    | SignIn
    | SignOut
    | SignedOut (Result Problem ())
    | GotRows Int (Result Problem Listed)
    | GotRecord Int (Result Problem Record)
    | GotNames String (Result Problem (List ( String, String )))
    | Searched String
    | Search
    | Filtered String String
    | More
    | Begin Transition
    | GiveUp
    | Typed String String
    | Submit
    | Saved Int String (Result Problem ())


update : Msg -> Model -> ( Model, Cmd Msg )
update msg model =
    case msg of
        Followed (Browser.Internal url) ->
            ( model, Nav.pushUrl model.key (Url.toString url) )

        Followed (Browser.External url) ->
            ( model, Nav.load url )

        Moved url ->
            open { model | url = url }

        GotSession (Ok session) ->
            open { model | who = Somebody session, busy = False, problem = Nothing }

        GotSession (Err problem) ->
            ( { model
                | busy = False
                , who =
                    case model.who of
                        Nobody typed ->
                            Nobody { typed | password = "" }

                        _ ->
                            Nobody { email = "", password = "" }
                , problem =
                    -- That nobody is signed in yet is not a problem.
                    if model.who == Unknown && problem.status == 401 then
                        Nothing

                    else
                        Just problem
              }
            , Cmd.none
            )

        TypedEmail email ->
            ( withSignIn (\typed -> { typed | email = email }) model, Cmd.none )

        TypedPassword password ->
            ( withSignIn (\typed -> { typed | password = password }) model, Cmd.none )

        SignIn ->
            case model.who of
                Nobody { email, password } ->
                    ( { model | busy = True, problem = Nothing }
                    , Api.call model.api words.failed Api.session GotSession <|
                        { method = "POST", url = "/api/session", headers = [], body = Just (E.object [ ( "email", E.string email ), ( "password", E.string password ) ]) }
                    )

                _ ->
                    ( model, Cmd.none )

        SignOut ->
            ( model, Api.call model.api words.failed (D.succeed ()) SignedOut { method = "DELETE", url = "/api/session", headers = [], body = Nothing } )

        SignedOut (Ok ()) ->
            ( { model | who = Nobody { email = "", password = "" }, screen = Missing, visit = model.visit + 1, names = Dict.empty, problem = Nothing }, Cmd.none )

        SignedOut (Err problem) ->
            ( { model | problem = Just problem }, Cmd.none )

        GotRows visit result ->
            arrived visit result model <|
                \listed ->
                    case model.screen of
                        Rows listing rows ->
                            let
                                items =
                                    rows.items ++ listed.items

                                next =
                                    case ( listed.next, listed.total ) of
                                        ( Nothing, Just total ) ->
                                            if List.length items < total && listed.items /= [] then
                                                Just ""

                                            else
                                                Nothing

                                        ( cursor, _ ) ->
                                            cursor
                            in
                            ( { model | busy = False, screen = Rows listing { rows | items = items, next = next, loaded = True } }, Cmd.none )

                        _ ->
                            ( model, Cmd.none )

        GotRecord visit result ->
            arrived visit result model <|
                \record ->
                    case model.screen of
                        One detail id _ _ ->
                            ( { model | busy = False, screen = One detail id (Just record) Nothing }, Cmd.none )

                        Editing form id _ _ ->
                            ( { model | busy = False, screen = Editing form id (Just record) (stored form record) }, Cmd.none )

                        _ ->
                            ( model, Cmd.none )

        GotNames url (Ok names) ->
            ( { model | names = Dict.insert url names model.names }, Cmd.none )

        GotNames _ (Err _) ->
            -- The key is shown in place of the name.
            ( model, Cmd.none )

        Searched text ->
            ( withRows (\rows -> { rows | search = text }) model, Cmd.none )

        Search ->
            fetchRows (fromStart model)

        Filtered name value ->
            fetchRows (fromStart (withRows (\rows -> { rows | filters = Dict.insert name value rows.filters }) model))

        More ->
            fetchRows (withRows (\rows -> { rows | page = rows.page + 1 }) model)

        Begin transition ->
            case model.screen of
                One detail id record _ ->
                    let
                        begun =
                            { model | problem = Nothing, screen = One detail id record (Just ( transition, initial transition.inputs )) }
                    in
                    if transition.inputs == [] && transition.confirm == "" then
                        submit begun

                    else
                        withNames (List.map .field transition.inputs) ( begun, Cmd.none )

                _ ->
                    ( model, Cmd.none )

        GiveUp ->
            case model.screen of
                One detail id record _ ->
                    ( { model | problem = Nothing, screen = One detail id record Nothing }, Cmd.none )

                _ ->
                    ( model, Cmd.none )

        Typed name value ->
            case model.screen of
                One detail id record (Just ( transition, values )) ->
                    ( { model | screen = One detail id record (Just ( transition, Dict.insert name value values )) }, Cmd.none )

                Editing form id record values ->
                    ( { model | screen = Editing form id record (Dict.insert name value values) }, Cmd.none )

                _ ->
                    ( model, Cmd.none )

        Submit ->
            submit model

        Saved visit back result ->
            arrived visit result model <|
                \() ->
                    if back == "" then
                        open model

                    else
                        ( { model | busy = False }, Nav.pushUrl model.key ("#" ++ back) )


{-| An answer: thrown away when it is for a page that was left, and back to signing in when the session has ended.
-}
arrived : Int -> Result Problem a -> Model -> (a -> ( Model, Cmd Msg )) -> ( Model, Cmd Msg )
arrived visit result model use =
    if visit /= model.visit then
        ( model, Cmd.none )

    else
        case result of
            Ok value ->
                use value

            Err problem ->
                if problem.status == 401 then
                    ( { model | busy = False, who = Nobody { email = "", password = "" }, problem = Just problem }, Cmd.none )

                else
                    ( { model | busy = False, problem = Just problem }, Cmd.none )


withSignIn : ({ email : String, password : String } -> { email : String, password : String }) -> Model -> Model
withSignIn change model =
    case model.who of
        Nobody typed ->
            { model | who = Nobody (change typed) }

        _ ->
            model


withRows change model =
    case model.screen of
        Rows listing rows ->
            { model | screen = Rows listing (change rows) }

        _ ->
            model


fromStart : Model -> Model
fromStart model =
    withRows (\rows -> { rows | items = [], next = Nothing, page = 1, loaded = False }) { model | visit = model.visit + 1 }


allowed : Session -> String -> Bool
allowed session permission =
    permission == "" || List.member permission session.permissions


admitted : Session -> Bool
admitted session =
    App.plan.roles == [] || List.any (\role -> List.member role session.roles) App.plan.roles


{-| Shows the page the address names.
-}
open : Model -> ( Model, Cmd Msg )
open before =
    let
        model =
            { before | visit = before.visit + 1, problem = Nothing, busy = False }

        path =
            case model.url.fragment of
                Just fragment ->
                    if fragment == "" then
                        App.plan.home

                    else
                        fragment

                Nothing ->
                    App.plan.home
    in
    case model.who of
        Somebody session ->
            if not (admitted session) || session.mustChange then
                ( { model | screen = Closed }, Cmd.none )

            else
                case find path App.plan.pages of
                    Nothing ->
                        ( { model | screen = Missing }, Cmd.none )

                    Just ( page, id ) ->
                        if allowed session page.permission then
                            show page id model

                        else
                            ( { model | screen = Closed }, Cmd.none )

        _ ->
            ( model, Cmd.none )


show : Page -> String -> Model -> ( Model, Cmd Msg )
show page id model =
    case page.view of
        ListView listing ->
            { model | screen = Rows listing { items = [], next = Nothing, page = 1, loaded = False, search = "", filters = Dict.empty } }
                |> fetchRows
                |> withNames (listing.columns ++ listing.filters)

        DetailView detail ->
            { model | screen = One detail id Nothing Nothing }
                |> fetchRecord (at id detail.endpoint)
                |> withNames detail.fields

        FormView form ->
            withNames (List.map .field form.inputs) <|
                if form.edits then
                    fetchRecord (at id form.endpoint) { model | screen = Editing form id Nothing Dict.empty }

                else
                    ( { model | screen = Editing form "" Nothing (initial form.inputs) }, Cmd.none )


{-| The page an address leads to. One that is written out goes before one with an id in it: `/new` is no id.
-}
find : String -> List Page -> Maybe ( Page, String )
find path pages =
    let
        literal page =
            if String.contains ":id" page.path then
                1

            else
                0
    in
    List.sortBy literal pages |> List.filterMap (\page -> fits (String.split "/" page.path) (String.split "/" path) "" |> Maybe.map (Tuple.pair page)) |> List.head


fits : List String -> List String -> String -> Maybe String
fits pattern path id =
    case ( pattern, path ) of
        ( [], [] ) ->
            Just id

        ( ":id" :: pattern_, part :: path_ ) ->
            if part == "" then
                Nothing

            else
                fits pattern_ path_ (Maybe.withDefault part (Url.percentDecode part))

        ( wanted :: pattern_, part :: path_ ) ->
            if wanted == part then
                fits pattern_ path_ id

            else
                Nothing

        _ ->
            Nothing


at : String -> String -> String
at id path =
    path |> String.replace "{id}" (Url.percentEncode id) |> String.replace ":id" (Url.percentEncode id)


fetchRows : Model -> ( Model, Cmd Msg )
fetchRows model =
    case model.screen of
        Rows listing rows ->
            let
                place =
                    if listing.offset then
                        [ Url.Builder.int "page" rows.page ]

                    else
                        List.map (Url.Builder.string "cursor") (Maybe.withDefault [] (Maybe.map List.singleton rows.next))

                asked =
                    ( "q", String.trim rows.search ) :: Dict.toList rows.filters |> List.filter (\( _, value ) -> value /= "") |> List.map (\( name, value ) -> Url.Builder.string name value)
            in
            ( { model | busy = True, problem = Nothing }
            , Api.call model.api words.failed Api.collection (GotRows model.visit) (get (listing.endpoint ++ Url.Builder.toQuery (asked ++ place)))
            )

        _ ->
            ( model, Cmd.none )


fetchRecord : String -> Model -> ( Model, Cmd Msg )
fetchRecord url model =
    ( { model | busy = True }, Api.call model.api words.failed Api.record (GotRecord model.visit) (get url) )


{-| Asks for the names of what the fields refer to, each list once for every page.
-}
withNames : List Field -> ( Model, Cmd Msg ) -> ( Model, Cmd Msg )
withNames fields ( model, cmd ) =
    let
        ask lookup =
            Api.call model.api words.failed (D.map (List.map (named lookup) << .items) Api.collection) (GotNames lookup.url) (get lookup.url)

        named lookup record =
            ( text_ Text lookup.key record, text_ Text lookup.label record )
    in
    ( model
    , List.filterMap .lookup fields
        |> List.map (\lookup -> ( lookup.url, lookup ))
        |> Dict.fromList
        |> Dict.values
        |> List.map ask
        |> (::) cmd
        |> Cmd.batch
    )


initial : List Input -> Values
initial inputs =
    Dict.fromList (List.map (\input -> ( input.field.name, input.initial )) inputs)


stored : Form -> Record -> Values
stored form record =
    Dict.fromList (List.map (\input -> ( input.field.name, text_ input.field.kind input.from record )) form.inputs)


text_ : Kind -> String -> Record -> String
text_ kind name record =
    Maybe.withDefault "" (Maybe.map (Api.typed kind) (Dict.get name record))


{-| What was typed. A field that is empty is left out, which the API takes for no value.
-}
sent : List Input -> Values -> List ( String, E.Value )
sent inputs values =
    List.filterMap
        (\{ field } ->
            case Dict.get field.name values of
                Nothing ->
                    Nothing

                Just "" ->
                    if field.kind == Bool then
                        Just ( field.name, E.bool False )

                    else
                        Nothing

                Just value ->
                    Just ( field.name, Api.encode field.kind value )
        )
        inputs


submit : Model -> ( Model, Cmd Msg )
submit model =
    let
        send back request =
            ( { model | busy = True, problem = Nothing }, Api.call model.api words.failed (D.succeed ()) (Saved model.visit back) request )
    in
    case model.screen of
        One _ id _ (Just ( transition, values )) ->
            send ""
                { method = "POST"
                , url = at id transition.endpoint
                , headers = []
                , body = Just (E.object (sent transition.inputs values))
                }

        Editing form id record values ->
            let
                old =
                    Maybe.withDefault Dict.empty record

                carried =
                    List.filterMap (\( name, from ) -> Maybe.map (Tuple.pair name) (Dict.get from old)) form.carried

                version =
                    Dict.get "version" old

                body =
                    carried
                        ++ sent form.inputs values
                        ++ (case ( form.version, version ) of
                                ( InBody, Just number ) ->
                                    [ ( "version", number ) ]

                                _ ->
                                    []
                           )
            in
            send form.back
                { method =
                    if form.edits then
                        "PUT"

                    else
                        "POST"
                , url = at id form.endpoint
                , headers =
                    case ( form.version, version ) of
                        ( InHeader, Just number ) ->
                            [ ( "If-Match", "\"" ++ Api.typed Number number ++ "\"" ) ]

                        _ ->
                            []
                , body = Just (E.object body)
                }

        _ ->
            ( model, Cmd.none )



-- VIEW


view : Model -> Browser.Document Msg
view model =
    { title = App.plan.title
    , body =
        case model.who of
            Unknown ->
                [ main_ [] [ p [ class "quiet" ] [ text words.loading ] ] ]

            Nobody typed ->
                [ viewSignIn model typed ]

            Somebody session ->
                [ header []
                    [ strong [] [ text App.plan.title ]
                    , nav [] (List.filter (\link -> admitted session && allowed session link.permission) App.plan.menu |> List.map (\link -> a [ href ("#" ++ link.path) ] [ text link.label ]))
                    , span [ class "quiet" ] [ text session.name ]
                    , button [ type_ "button", onClick SignOut ] [ text words.signOut ]
                    ]
                , main_ [] (viewScreen model session)
                ]
    }


viewSignIn : Model -> { email : String, password : String } -> Html Msg
viewSignIn model typed =
    main_ [ class "narrow" ]
        [ Html.form [ class "card", onSubmit SignIn ]
            [ div [ class "bar" ] [ h1 [] [ text App.plan.title ] ]
            , viewProblem model
            , label [] [ text words.email, input [ type_ "email", name "email", attribute "autocomplete" "username", required True, value typed.email, onInput TypedEmail ] [] ]
            , label [] [ text words.password, input [ type_ "password", name "password", attribute "autocomplete" "current-password", required True, value typed.password, onInput TypedPassword ] [] ]
            , button [ class "main", disabled model.busy ] [ text words.signIn ]
            ]
        ]


viewProblem : Model -> Html Msg
viewProblem model =
    case model.problem of
        Just problem ->
            p [ class "problem", attribute "role" "alert" ] [ text problem.detail ]

        Nothing ->
            text ""


viewScreen : Model -> Session -> List (Html Msg)
viewScreen model session =
    case model.screen of
        Missing ->
            [ p [] [ text words.notFound ] ]

        Closed ->
            [ p []
                [ text
                    (if not (admitted session) then
                        words.wrongClient

                     else if session.mustChange then
                        words.mustChange

                     else
                        words.noAccess
                    )
                ]
            ]

        Rows listing rows ->
            [ div [ class "bar" ] (h1 [] [ text listing.title ] :: viewLink session "" listing.create)
            , viewProblem model
            , div [ class "bar" ]
                ((if listing.search then
                    [ Html.form [ onSubmit Search ] [ label [] [ text words.search, input [ type_ "search", value rows.search, onInput Searched ] [] ] ] ]

                  else
                    []
                 )
                    ++ List.map (viewFilter model rows.filters) listing.filters
                )
            , if rows.items /= [] then
                div [ class "card scroll" ]
                    [ table []
                        [ thead [] [ tr [] (List.map (\field -> th [ scope "col" ] [ text field.label ]) listing.columns) ]
                        , tbody [] (List.map (viewRow model listing) rows.items)
                        ]
                    ]

              else if rows.loaded then
                p [ class "quiet" ] [ text listing.empty ]

              else if model.busy then
                p [ class "quiet" ] [ text words.loading ]

              else
                text ""
            , if rows.next /= Nothing then
                button [ type_ "button", onClick More, disabled model.busy ] [ text words.more ]

              else
                text ""
            ]

        One _ _ Nothing _ ->
            [ viewWaiting model ]

        One detail id (Just record) doing ->
            let
                state =
                    Maybe.map (\field -> text_ field.kind field.name record) detail.state

                possible transition =
                    allowed session transition.permission && (state == Nothing || List.any (\from -> Just from == state) transition.from)
            in
            [ div [ class "bar" ]
                (h1 [] [ text (text_ Text detail.titleField record) ]
                    :: (case detail.state of
                            Just field ->
                                [ span [ class "badge" ] [ text (shown model field record) ] ]

                            Nothing ->
                                []
                       )
                    ++ viewLink session id detail.edit
                )
            , viewProblem model
            , div [ class "card" ]
                [ dl [] (List.concatMap (\field -> [ dt [] [ text field.label ], dd [] [ text (shown model field record) ] ]) detail.fields) ]
            , case doing of
                Just ( transition, values ) ->
                    Html.form [ class "card", onSubmit Submit ]
                        ((if transition.confirm == "" then
                            text ""

                          else
                            p [] [ text transition.confirm ]
                         )
                            :: List.map (viewInput model values) transition.inputs
                            ++ [ div [ class "bar" ]
                                    [ button [ class "main", disabled model.busy ] [ text transition.label ]
                                    , button [ type_ "button", onClick GiveUp ] [ text words.cancel ]
                                    ]
                               ]
                        )

                Nothing ->
                    div [ class "bar" ] (List.filter possible detail.transitions |> List.map (\transition -> button [ type_ "button", disabled model.busy, onClick (Begin transition) ] [ text transition.label ]))
            ]

        Editing form _ record values ->
            if form.edits && record == Nothing then
                [ viewWaiting model ]

            else
                [ div [ class "bar" ] [ h1 [] [ text form.title ] ]
                , viewProblem model
                , Html.form [ class "card", onSubmit Submit ]
                    (List.map (viewInput model values) form.inputs
                        ++ [ div [ class "bar" ]
                                [ button [ class "main", disabled model.busy ] [ text form.submit ]
                                , a [ class "button", href ("#" ++ form.back) ] [ text words.cancel ]
                                ]
                           ]
                    )
                ]


viewWaiting : Model -> Html Msg
viewWaiting model =
    if model.problem == Nothing then
        p [ class "quiet" ] [ text words.loading ]

    else
        viewProblem model


viewLink : Session -> String -> Maybe Link -> List (Html Msg)
viewLink session id link =
    case link of
        Just { path, label, permission } ->
            if allowed session permission then
                [ a [ class "button main", href ("#" ++ at id path) ] [ text label ] ]

            else
                []

        Nothing ->
            []


viewRow : Model -> Listing -> Record -> Html Msg
viewRow model listing record =
    let
        link =
            "#" ++ at (text_ Text listing.key record) listing.open

        cell index field =
            td []
                [ if index == 0 && listing.open /= "" then
                    a [ href link ] [ text (shown model field record) ]

                  else if field.kind == Enum then
                    span [ class "badge" ] [ text (shown model field record) ]

                  else
                    text (shown model field record)
                ]
    in
    tr [] (List.indexedMap cell listing.columns)


viewFilter : Model -> Values -> Field -> Html Msg
viewFilter model values field =
    label []
        [ text field.label
        , viewSelect (Filtered field.name) words.all (choices model field) (Maybe.withDefault "" (Dict.get field.name values)) []
        ]


viewSelect : (String -> Msg) -> String -> List ( String, String ) -> String -> List (Attribute Msg) -> Html Msg
viewSelect toMsg empty options chosen more =
    select (onInput toMsg :: more)
        (List.map (\( key, name ) -> option [ value key, selected (key == chosen) ] [ text name ]) (( "", empty ) :: options))


viewInput : Model -> Values -> Input -> Html Msg
viewInput model values { field, required } =
    let
        typed =
            Maybe.withDefault "" (Dict.get field.name values)

        plain kind more =
            input ([ type_ kind, value typed, onInput (Typed field.name), Html.Attributes.required required ] ++ more) []

        title =
            if field.kind == DateTime then
                field.label ++ " (UTC)"

            else
                field.label

        problem =
            case Maybe.andThen (.fields >> Dict.get field.name) model.problem of
                Just message ->
                    span [ class "problem" ] [ text message ]

                Nothing ->
                    text ""
    in
    if field.kind == Bool then
        label [ class "check" ] [ input [ type_ "checkbox", checked (typed == "true"), onCheck (yesNo >> Typed field.name) ] [], text title, problem ]

    else
        label []
            [ text title
            , case field.kind of
                Multiline ->
                    textarea [ value typed, onInput (Typed field.name), Html.Attributes.required required ] []

                Number ->
                    plain "number" [ step "any" ]

                Decimal ->
                    plain "text" [ attribute "inputmode" "decimal" ]

                Date ->
                    plain "date" []

                DateTime ->
                    plain "datetime-local" []

                Time ->
                    plain "time" []

                Enum ->
                    viewSelect (Typed field.name) words.none (choices model field) typed [ Html.Attributes.required required ]

                Ref ->
                    viewSelect (Typed field.name) words.none (choices model field) typed [ Html.Attributes.required required ]

                _ ->
                    plain "text" []
            , problem
            ]


yesNo : Bool -> String
yesNo yes =
    if yes then
        "true"

    else
        "false"


choices : Model -> Field -> List ( String, String )
choices model field =
    case ( field.kind, field.lookup ) of
        ( Bool, _ ) ->
            [ ( "true", words.yes ), ( "false", words.no ) ]

        ( _, Just lookup ) ->
            Maybe.withDefault [] (Dict.get lookup.url model.names)

        _ ->
            field.choices


{-| A value in words: the name of what it refers to, and the label of a choice.
-}
shown : Model -> Field -> Record -> String
shown model field record =
    let
        value =
            Maybe.withDefault "" (Maybe.map (Api.shown field.kind) (Dict.get field.name record))
    in
    choices model field |> List.filter (\( key, _ ) -> key == value) |> List.head |> Maybe.map Tuple.second |> Maybe.withDefault value
