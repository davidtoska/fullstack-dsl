module Plan exposing (Detail, Field, Form, Input, Kind(..), Link, Listing, Lookup, Page, Plan, Transition, Version(..), View(..), Words)

{-| What the specification decides about this client. `App.elm` holds the one
value of the type `Plan`, and `Main.elm` shows it.
-}


type Kind
    = Text
    | Multiline
    | Number
    | Decimal
    | Bool
    | Date
    | DateTime
    | Time
    | Enum
    | Ref
    | Money


type alias Lookup =
    { url : String, key : String, label : String }


type alias Field =
    { name : String
    , label : String
    , kind : Kind
    , choices : List ( String, String )
    , lookup : Maybe Lookup
    }


type alias Input =
    { field : Field, required : Bool, initial : String, from : String }


type alias Link =
    { path : String, label : String, permission : String }


type alias Listing =
    { title : String
    , endpoint : String
    , key : String
    , offset : Bool
    , search : Bool
    , columns : List Field
    , filters : List Field
    , empty : String
    , open : String
    , create : Maybe Link
    }


type alias Transition =
    { endpoint : String
    , label : String
    , from : List String
    , permission : String
    , confirm : String
    , inputs : List Input
    }


type alias Detail =
    { endpoint : String
    , titleField : String
    , fields : List Field
    , state : Maybe Field
    , edit : Maybe Link
    , transitions : List Transition
    }


type Version
    = InBody
    | InHeader
    | NoVersion


type alias Form =
    { title : String
    , endpoint : String
    , edits : Bool
    , inputs : List Input
    , carried : List ( String, String )
    , version : Version
    , submit : String
    , back : String
    }


type View
    = ListView Listing
    | DetailView Detail
    | FormView Form


type alias Page =
    { path : String, permission : String, view : View }


type alias Words =
    { signIn : String
    , signOut : String
    , email : String
    , password : String
    , loading : String
    , empty : String
    , more : String
    , search : String
    , all : String
    , yes : String
    , no : String
    , none : String
    , save : String
    , cancel : String
    , reason : String
    , failed : String
    , wrongClient : String
    , noAccess : String
    , notFound : String
    , mustChange : String
    }


type alias Plan =
    { title : String
    , roles : List String
    , home : String
    , menu : List Link
    , pages : List Page
    , words : Words
    }
